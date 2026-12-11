/**
 * 01-meme-trading · 零 Token 本地实时扫描器 & 纸面台账自动结算器
 *
 * 用法:
 *   node src/scanner/run-scan.js                  # 扫描 DexScreener Solana 热门代币并自动结算开放纸面单
 *   node src/scanner/run-scan.js --ca <CA地址>    # 对单个 Solana CA 进行即时二段形态与 v2 规则体检
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { STRATEGIES, RUNTIME } from '../config.js';
import { fetchHotSolanaTokens, fetchTokenByCA, fetchPoolOHLCV15m } from '../data/market-api.js';
import { detectTwoLegPattern, evaluateSignalFilters } from '../strategy/twoleg-detector.js';
import { simulateTradeOnCandles } from '../strategy/exit-simulator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');
const dataDir = path.join(projectRoot, 'data');
const statePath = path.join(dataDir, 'paper_state.json');
const ledgerPath = path.join(dataDir, 'paper_ledger.jsonl');

if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

function loadState() {
  if (fs.existsSync(statePath)) return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  return { nextId: 1, lastSeenByCa: {}, openSignals: [], stats: { settled: 0, wins: 0, partials: 0, losses: 0, expired: 0, totalR: 0 } };
}

function saveState(state) {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
}

function appendLedger(record) {
  fs.appendFileSync(ledgerPath, JSON.stringify(record) + '\n', 'utf8');
}

async function inspectSingleCA(ca, strategy) {
  const meta = await fetchTokenByCA(ca);
  if (!meta) {
    console.log(`[SKIP] ${ca}: DexScreener 未找到 Solana 池子`);
    return null;
  }
  const candles = await fetchPoolOHLCV15m(meta.pairAddress, { limit: 120, useCache: false });
  const pattern = detectTwoLegPattern(candles, strategy);
  if (!pattern.matched) {
    return { meta, pattern, filter: null };
  }
  const filter = evaluateSignalFilters({ tokenMeta: meta, pattern, chipEval: null, hotSrc: '1h' }, strategy);
  return { meta, pattern, filter, candles };
}

async function settleOpenSignals(state, strategy) {
  const stillOpen = [];
  for (const sig of state.openSignals) {
    try {
      const candles = await fetchPoolOHLCV15m(sig.pairAddress, { limit: 200, useCache: false });
      const future = candles.filter(c => c.ts > sig.entryTs);
      if (future.length === 0) {
        stillOpen.push(sig);
        continue;
      }
      const sim = simulateTradeOnCandles({
        entryPrice: sig.entryPrice,
        stopPrice: sig.stopPrice,
        entryTs: sig.entryTs,
        candlesAfterEntry: future,
        exitConfig: strategy.exit,
      });
      if (sim.outcome === 'OPEN' || sim.outcome === 'PARTIAL_OPEN') {
        stillOpen.push(sig);
      } else {
        const closedRec = { ...sig, ...sim, settledAt: new Date().toISOString() };
        appendLedger(closedRec);
        state.stats.settled++;
        state.stats.totalR = Number((state.stats.totalR + sim.pnlR).toFixed(3));
        if (sim.outcome === 'WIN') state.stats.wins++;
        else if (sim.outcome === 'LOSS') state.stats.losses++;
        else if (sim.outcome.startsWith('PARTIAL')) state.stats.partials++;
        else state.stats.expired++;
        console.log(`[SETTLED #${sig.id}] ${sig.symbol} -> ${sim.outcome} (${sim.pnlR >= 0 ? '+' : ''}${sim.pnlR}R)`);
      }
    } catch {
      stillOpen.push(sig);
    }
  }
  state.openSignals = stillOpen;
}

async function main() {
  const args = process.argv.slice(2);
  const strategy = STRATEGIES.v2_refactored;
  const caIdx = args.indexOf('--ca');

  if (caIdx >= 0 && args[caIdx + 1]) {
    const ca = args[caIdx + 1];
    console.log(`正在体检单个 CA (${strategy.label}): ${ca}`);
    const res = await inspectSingleCA(ca, strategy);
    if (!res) return;
    console.log(`\n代币: ${res.meta.symbol} (${res.meta.name})`);
    console.log(`市值: $${Math.round(res.meta.mcapUsd).toLocaleString()} | 流动性: $${Math.round(res.meta.liquidityUsd).toLocaleString()} | 24h量: $${Math.round(res.meta.volume24hUsd).toLocaleString()} | 币龄: ${res.meta.ageHours ? res.meta.ageHours.toFixed(1) + 'h' : '未知'}`);
    if (!res.pattern.matched) {
      console.log(`形态未命中: ${res.pattern.reason}`);
      return;
    }
    console.log(`形态命中: 阶段=${res.pattern.stage} | 止损距离=${(res.pattern.sdPct * 100).toFixed(1)}% | 拉升=${res.pattern.metrics.leg1Multiple}x | 回撤=-${res.pattern.metrics.pullbackPct}% | 缩量比=${res.pattern.metrics.volRatio}`);
    console.log(`入场价=${res.pattern.entryPrice} | 止损价=${res.pattern.stopPrice} | 目标价(1:${strategy.exit.rrTarget})=${res.pattern.targetPrice} | 需破前高=${res.pattern.needsBreakoutHigh}`);
    console.log(`v2 过滤结果: ${res.filter.executable ? '✅ 通过（待核对 GMGN 前100 筹码 C/D ≥ 14%）' : '❌ 拦截: ' + res.filter.reasons.join('；')}`);
    return;
  }

  // 常规零 Token 批量扫描
  const state = loadState();
  console.log(`[${new Date().toISOString()}] 启动零 Token 扫描 (${strategy.label})...`);
  await settleOpenSignals(state, strategy);

  const hotCas = await fetchHotSolanaTokens(25);
  console.log(`拉取到 ${hotCas.length} 个 Solana 热门候选代币，开始形态检测...`);

  const now = Date.now();
  const dedupeMs = RUNTIME.dedupeHours * 3600_000;
  let hits = 0;

  for (const ca of hotCas) {
    if (state.lastSeenByCa[ca] && now - state.lastSeenByCa[ca] < dedupeMs) continue;
    try {
      const res = await inspectSingleCA(ca, strategy);
      if (res && res.pattern.matched && res.filter.executable) {
        hits++;
        const id = state.nextId++;
        const sig = {
          id,
          ca,
          symbol: res.meta.symbol,
          pairAddress: res.meta.pairAddress,
          entryTs: res.candles[res.candles.length - 1].ts,
          signalTime: new Date().toISOString(),
          stage: res.pattern.stage,
          entryMcap: Math.round(res.meta.mcapUsd),
          entryPrice: res.pattern.entryPrice,
          stopPrice: res.pattern.stopPrice,
          targetPrice: res.pattern.targetPrice,
          sdPct: res.pattern.sdPct,
          inGoldenBand: res.filter.inGoldenBand,
          metrics: res.pattern.metrics,
        };
        state.openSignals.push(sig);
        state.lastSeenByCa[ca] = now;
        console.log(`\n🚨 [NEW SIGNAL #${id}] ${sig.symbol} (${ca})`);
        console.log(`   市值: $${(sig.entryMcap / 1000).toFixed(1)}K ${sig.inGoldenBand ? '⭐黄金带' : ''} | 阶段: ${sig.stage} | 止损距离: ${(sig.sdPct * 100).toFixed(1)}%`);
        const exitDesc = strategy.exit.mode === 'partial_be'
          ? `+${strategy.exit.partialTakeR}R平半仓+宽保本(${strategy.exit.movedStopR ?? 0}R) | 终极目标: ${sig.targetPrice}`
          : `PVP 1:${strategy.exit.rrTarget} / ${strategy.exit.expireHours}h | 目标: ${sig.targetPrice}`;
        console.log(`   入场: ${sig.entryPrice} | 止损: ${sig.stopPrice} | ${exitDesc}`);
      }
      await new Promise(r => setTimeout(r, 300));
    } catch {
      // 单个代币接口失败不影响整体扫描
    }
  }

  saveState(state);
  console.log(`\n本轮扫描完成: 新命中 ${hits} 笔 | 当前开放 ${state.openSignals.length} 笔 | 累计结算 ${state.stats.settled} 笔 (${state.stats.totalR >= 0 ? '+' : ''}${state.stats.totalR}R)`);
}

main().catch(err => {
  console.error('Scanner error:', err);
  process.exit(1);
});
