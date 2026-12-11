/**
 * 01-meme-trading · 两阶段前端状态机扫描引擎 (Watchlist State Machine v3.1)
 *
 * 完整闭环：
 *   Stage A（多源捕手）: GeckoTerminal 3核心榜 + DexScreener多维搜索 -> 批量补全行情 -> RugCheck 链上筹码安全筛 -> 入池 watchlist.json (72h)
 *   Stage B（脱离热搜伏击）: 按轮转优先级拉取观察池 15m K线 -> 计算 Volume Profile 筹码拖底 (VP_C / VP_D / POC) + 二段形态 -> 命中即写入纸面台账 & 告警日志
 *   Stage C（自动结算 & 看板）: 自动结算开放纸面单 -> 刷新本地静态 HTML 雷达看板 reports/radar-dashboard.html
 *
 * 用法:
 *   node src/scanner/watchlist-engine.js             # 执行一轮完整扫描 + 结算 + 刷新看板
 *   node src/scanner/watchlist-engine.js --list      # 查看当前观察池
 *   node src/scanner/watchlist-engine.js --loop 10   # 常驻零 Token 守护模式（每 10 分钟自动扫一轮）
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { STRATEGIES, RUNTIME } from '../config.js';
import { discoverMultiSourceCandidates, enrichWithDexScreenerBatch } from '../data/discovery-sources.js';
import { fetchOnchainChipAudit, evaluateFrontEndChipHealth } from '../data/onchain-chip.js';
import { fetchPoolOHLCV15m } from '../data/market-api.js';
import { detectTwoLegPattern } from '../strategy/twoleg-detector.js';
import { computeVolumeProfile } from '../strategy/volume-profile.js';
import { simulateTradeOnCandles } from '../strategy/exit-simulator.js';
import { renderRadarDashboard } from './dashboard-renderer.js';
import { sendAlert } from './notifier.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');
const dataDir = path.join(projectRoot, 'data');
const reportsDir = path.join(projectRoot, 'reports');
const watchlistPath = path.join(dataDir, 'watchlist.json');
const paperStatePath = path.join(dataDir, 'paper_state.json');
const paperLedgerPath = path.join(dataDir, 'paper_ledger.jsonl');
const alertsPath = path.join(dataDir, 'alerts.jsonl');
const dashboardPath = path.join(reportsDir, 'radar-dashboard.html');

if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
if (!fs.existsSync(reportsDir)) fs.mkdirSync(reportsDir, { recursive: true });

const WATCHLIST_TTL_MS = 72 * 3600_000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function loadJson(p, fallback) {
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback;
}
function saveJson(p, obj) {
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
}
function appendJsonl(p, obj) {
  fs.appendFileSync(p, JSON.stringify(obj) + '\n', 'utf8');
}

function printWatchlistSummary(wl) {
  const list = Object.values(wl.items).sort((a, b) => (b.chipScore || 0) - (a.chipScore || 0));
  console.log(`\n=== 当前本地动态观察池 (${list.length} 个存活代币, 更新于 ${wl.updatedAt || 'N/A'}) ===`);
  if (list.length === 0) return console.log('  (空)');
  console.log('  符号       | 状态             | 市值      | 持币人 | 非池Top10 | VP筹码(C/D)      | 筹码分 | 来源');
  console.log('  ' + '-'.repeat(106));
  for (const it of list) {
    const sym = (it.symbol || '').padEnd(10).slice(0, 10);
    const st = (it.state || '').padEnd(16).slice(0, 16);
    const mc = `$${Math.round((it.lastMcapUsd || 0) / 1000)}K`.padEnd(9);
    const hd = String(it.totalHolders ?? '-').padEnd(6);
    const t10 = it.top10NonLpPct != null ? `${it.top10NonLpPct}%`.padEnd(9) : '-'.padEnd(9);
    const vp = it.volumeProfile?.valid
      ? `${it.volumeProfile.grade}(${it.volumeProfile.vpC}/${it.volumeProfile.vpD})`.padEnd(16).slice(0, 16)
      : '待K线'.padEnd(16);
    const sc = String(it.chipScore ?? '-').padEnd(6);
    console.log(`  ${sym} | ${st} | ${mc} | ${hd} | ${t10} | ${vp} | ${sc} | ${(it.sources || []).slice(0, 2).join(',')}`);
  }
}

async function fetchCandlesSafe(pairAddress, maxCacheAgeMs = 10 * 60_000) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await fetchPoolOHLCV15m(pairAddress, { limit: 150, useCache: true, maxCacheAgeMs });
    } catch (e) {
      if (String(e.message).includes('429') && attempt === 1) {
        await sleep(8000);
      } else {
        return null;
      }
    }
  }
  return null;
}

async function runSingleCycle() {
  const wl = loadJson(watchlistPath, { updatedAt: null, items: {} });
  const paperState = loadJson(paperStatePath, {
    nextId: 1,
    lastSeenByCa: {},
    openSignals: [],
    stats: { settled: 0, wins: 0, partials: 0, losses: 0, expired: 0, totalR: 0 },
  });
  const strategy = STRATEGIES.v2_refactored;
  const now = Date.now();

  console.log(`\n[${new Date().toISOString()}] 启动前端状态机雷达 v3.1 (${strategy.label})...`);

  // =========================================================================
  // STAGE A: 多源捕手 + 链上筹码与安全前置筛
  // =========================================================================
  const rawCandidates = await discoverMultiSourceCandidates();
  const enriched = await enrichWithDexScreenerBatch(rawCandidates);

  const prePassed = enriched.filter(t => {
    if (t.mcapUsd < 150_000 || t.mcapUsd > 8_000_000) return false;
    if (t.liquidityUsd < 15_000 || t.volume24hUsd < 100_000) return false;
    if (t.turnoverRatio24h < 1.0) return false;
    if (t.ageHours != null && (t.ageHours < 2 || t.ageHours > 60 * 24)) return false;
    return true;
  });
  console.log(`[Stage A] 多源去重 ${enriched.length} 个 -> 基础初筛通过 ${prePassed.length} 个`);

  let newlyAdded = 0;
  let rejectedByChip = 0;

  for (const t of prePassed) {
    let audit = null;
    try {
      audit = await fetchOnchainChipAudit(t.ca);
      await sleep(180);
    } catch {
      audit = null;
    }
    const chipHealth = evaluateFrontEndChipHealth(audit, t);
    if (chipHealth.status === 'REJECT') {
      rejectedByChip++;
      continue;
    }

    const existing = wl.items[t.ca];
    if (!existing) {
      newlyAdded++;
      wl.items[t.ca] = {
        ca: t.ca,
        symbol: t.symbol,
        pairAddress: t.pairAddress,
        addedAt: now,
        lastSeenAt: now,
        lastKlineCheckedAt: 0,
        sources: t.sources,
        isBoosted: t.isBoosted,
        state: 'LEG1_WATCHING',
        peakMcapUsd: t.mcapUsd,
        lastMcapUsd: t.mcapUsd,
        liquidityUsd: t.liquidityUsd,
        volume24hUsd: t.volume24hUsd,
        turnoverRatio24h: t.turnoverRatio24h,
        totalHolders: audit?.totalHolders ?? null,
        top10NonLpPct: audit?.top10NonLpPct ?? null,
        insiderPct: audit?.insiderPct ?? null,
        chipStatus: chipHealth.status,
        chipScore: chipHealth.score,
        buyRatio1h: chipHealth.buyRatio1h,
        drawdownFromPeakPct: 0,
        volumeProfile: null,
        lastTriggeredAt: null,
      };
    } else {
      existing.lastSeenAt = now;
      existing.lastMcapUsd = t.mcapUsd;
      existing.peakMcapUsd = Math.max(existing.peakMcapUsd || 0, t.mcapUsd);
      existing.liquidityUsd = t.liquidityUsd;
      existing.volume24hUsd = t.volume24hUsd;
      existing.turnoverRatio24h = t.turnoverRatio24h;
      existing.isBoosted = t.isBoosted;
      existing.sources = [...new Set([...(existing.sources || []), ...t.sources])];
      if (audit) {
        existing.totalHolders = audit.totalHolders;
        existing.top10NonLpPct = audit.top10NonLpPct;
        existing.insiderPct = audit.insiderPct;
      }
      existing.chipStatus = chipHealth.status;
      existing.chipScore = chipHealth.score;
      existing.buyRatio1h = chipHealth.buyRatio1h;
      existing.drawdownFromPeakPct = existing.peakMcapUsd > 0
        ? Number((((existing.peakMcapUsd - t.mcapUsd) / existing.peakMcapUsd) * 100).toFixed(1))
        : 0;
    }
  }
  console.log(`  链上筹码筛完: 新入池 ${newlyAdded} 个 | 拦截 ${rejectedByChip} 个`);

  // 清理超过 72h 过期标的
  for (const [ca, it] of Object.entries(wl.items)) {
    if (now - it.addedAt > WATCHLIST_TTL_MS) delete wl.items[ca];
  }

  // =========================================================================
  // STAGE B: 脱离热搜持续伏击（Round-Robin 轮转 + Volume Profile 筹码拖底）
  // =========================================================================
  const activeItems = Object.values(wl.items);
  // 优先检查最久没查过 K 线的标的，保证大观察池也能 100% 轮转覆盖
  activeItems.sort((a, b) => (a.lastKlineCheckedAt || 0) - (b.lastKlineCheckedAt || 0));
  const checkBatch = activeItems.slice(0, 12);
  console.log(`[Stage B] 本轮轮转体检 ${checkBatch.length}/${activeItems.length} 个观察池标的（15m K线 + VP筹码拖底）...`);

  const readySignals = [];
  let klineChecked = 0;

  for (const it of checkBatch) {
    const candles = await fetchCandlesSafe(it.pairAddress, 10 * 60_000);
    if (!candles || candles.length < 30) {
      await sleep(2200);
      continue;
    }
    klineChecked++;
    it.lastKlineCheckedAt = Date.now();

    // 1. 计算基于真实成交量的筹码分布 (VP_C / VP_D / POC / VWAP)
    const vp = computeVolumeProfile(candles, { thresholdPct: strategy.chip.thresholdPct });
    it.volumeProfile = vp;

    // 2. 检测二段形态
    const pat = detectTwoLegPattern(candles, strategy);
    if (!pat.matched) {
      it.state = it.drawdownFromPeakPct >= 20 ? 'PULLBACK_WAIT' : 'LEG1_WATCHING';
      it.lastPatternNote = pat.reason;
    } else {
      const sdOk = pat.sdPct >= strategy.filters.minStopDistPct && pat.sdPct <= strategy.filters.maxStopDistPct;
      const mcapOk = it.lastMcapUsd >= strategy.filters.minMcapUsd && it.lastMcapUsd <= strategy.filters.maxMcapUsd;
      const vpOk = vp.valid && vp.passSupport;

      if (pat.stage === 'consolidation' && sdOk && mcapOk && vpOk) {
        it.state = 'WINDOW_READY';
        it.lastPatternNote = `横盘+VP${vp.grade} sd=${(pat.sdPct * 100).toFixed(1)}%`;
        const inCooldown = it.lastTriggeredAt && (now - it.lastTriggeredAt < RUNTIME.dedupeHours * 3600_000);
        if (!inCooldown) {
          it.lastTriggeredAt = now;
          const sigId = paperState.nextId++;
          const sig = {
            id: sigId,
            ca: it.ca,
            symbol: it.symbol,
            pairAddress: it.pairAddress,
            entryTs: candles[candles.length - 1].ts,
            signalTime: new Date().toISOString(),
            stage: pat.stage,
            entryMcap: it.lastMcapUsd,
            entryPrice: pat.entryPrice,
            stopPrice: pat.stopPrice,
            targetPrice: pat.targetPrice,
            sdPct: pat.sdPct,
            chipScore: it.chipScore,
            vpGrade: vp.grade,
            vpC: vp.vpC,
            vpD: vp.vpD,
          };
          paperState.openSignals.push(sig);
          paperState.lastSeenByCa[it.ca] = now;
          appendJsonl(alertsPath, sig);
          readySignals.push({ item: it, pattern: pat, vp, sig });
          await sendAlert(`🚨 [Meme二段入场窗口 #${sigId}] ${it.symbol}`, [
            `CA: ${it.ca}`,
            `市值: $${Math.round(it.lastMcapUsd / 1000)}K | 持币人: ${it.totalHolders ?? '-'} | 非池Top10: ${it.top10NonLpPct ?? '-'}%`,
            `VP筹码: ${vp.grade} (C:${vp.vpC}% / D:${vp.vpD}%) | 筹码分: ${it.chipScore}`,
            `入场: ${pat.entryPrice} | 止损: ${pat.stopPrice} (sd ${(pat.sdPct * 100).toFixed(1)}%) | 目标: ${pat.targetPrice}`,
            `GMGN: https://gmgn.ai/sol/token/${it.ca}`,
          ]);
        }
      } else if (pat.stage === 'rally' && sdOk && mcapOk) {
        it.state = 'RALLY_OBSERVE';
        it.lastPatternNote = `拉升中 sd=${(pat.sdPct * 100).toFixed(1)}% VP:${vp.grade}`;
      } else {
        it.state = 'FORMING';
        it.lastPatternNote = `${pat.stage} sd=${(pat.sdPct * 100).toFixed(1)}% VP:${vp.grade}`;
      }
    }
    await sleep(2200);
  }

  // =========================================================================
  // STAGE C: 自动结算开放纸面单 + 刷新本地 HTML 雷达看板
  // =========================================================================
  const stillOpen = [];
  for (const sig of paperState.openSignals) {
    const candles = await fetchCandlesSafe(sig.pairAddress, 5 * 60_000);
    if (!candles) { stillOpen.push(sig); continue; }
    const future = candles.filter(c => c.ts > sig.entryTs);
    if (future.length === 0) { stillOpen.push(sig); continue; }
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
      appendJsonl(paperLedgerPath, { ...sig, ...sim, settledAt: new Date().toISOString() });
      paperState.stats.settled++;
      paperState.stats.totalR = Number((paperState.stats.totalR + sim.pnlR).toFixed(3));
      if (sim.outcome === 'WIN') paperState.stats.wins++;
      else if (sim.outcome === 'LOSS') paperState.stats.losses++;
      else if (sim.outcome.startsWith('PARTIAL')) paperState.stats.partials++;
      else paperState.stats.expired++;
      console.log(`  [纸面结算 #${sig.id}] ${sig.symbol} -> ${sim.outcome} (${sim.pnlR >= 0 ? '+' : ''}${sim.pnlR}R)`);
      await sendAlert(`📒 [纸面结算 #${sig.id}] ${sig.symbol} -> ${sim.outcome} (${sim.pnlR >= 0 ? '+' : ''}${sim.pnlR}R)`, [
        `累计已结算: ${paperState.stats.settled} 笔 | 累计净值: ${paperState.stats.totalR >= 0 ? '+' : ''}${paperState.stats.totalR}R`,
      ]);
    }
    await sleep(1500);
  }
  paperState.openSignals = stillOpen;

  wl.updatedAt = new Date().toISOString();
  saveJson(watchlistPath, wl);
  saveJson(paperStatePath, paperState);
  renderRadarDashboard({ watchlist: wl, paperState, outPath: dashboardPath });

  printWatchlistSummary(wl);
  console.log(`\n=== 本轮汇总: K线体检 ${klineChecked}/${checkBatch.length} | 新触发入场窗口 ${readySignals.length} 笔 | 纸面开放 ${paperState.openSignals.length} 笔 ===`);
  console.log(`本地可视化看板已刷新 -> ${dashboardPath}`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--list')) {
    const wl = loadJson(watchlistPath, { updatedAt: null, items: {} });
    printWatchlistSummary(wl);
    return;
  }

  const loopIdx = args.indexOf('--loop');
  if (loopIdx >= 0) {
    const mins = Math.max(3, parseInt(args[loopIdx + 1], 10) || 10);
    console.log(`启动零 Token 常驻守护模式：每 ${mins} 分钟自动执行一轮前端扫描（Ctrl+C 退出）`);
    while (true) {
      try {
        await runSingleCycle();
      } catch (e) {
        console.error('Cycle error:', e.message);
      }
      console.log(`休眠 ${mins} 分钟等待下一轮...`);
      await sleep(mins * 60_000);
    }
  } else {
    await runSingleCycle();
  }
}

main().catch(err => {
  console.error('Watchlist engine error:', err);
  process.exit(1);
});
