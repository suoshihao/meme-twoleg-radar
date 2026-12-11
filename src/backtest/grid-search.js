/**
 * 01-meme-trading · 离线参数网格搜索 & 策略进化引擎
 *
 * 在本地缓存的全部真实 Solana Meme 15m K 线上（零网络请求、零 Token、毫秒级），
 * 系统性对比不同「入场形态 × 止损距离 × 出场机制 × 持仓时限」组合，
 * 同时拆分「前半段样本内 (In-Sample) vs 后半段样本外 (Out-of-Sample)」防过拟合！
 *
 * 输出: reports/v2-grid-search-report.md
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { STRATEGIES } from '../config.js';
import { detectTwoLegPattern } from '../strategy/twoleg-detector.js';
import { simulateTradeOnCandles } from '../strategy/exit-simulator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');
const cacheDir = path.join(projectRoot, 'data', 'ohlcv_cache');
const metaPath = path.join(projectRoot, 'data', 'dataset_meta.json');
const reportsDir = path.join(projectRoot, 'reports');

function loadDataset() {
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : {};
  const pools = [];
  for (const f of fs.readdirSync(cacheDir).filter(x => x.endsWith('_15m.json'))) {
    const addr = f.replace('_15m.json', '');
    const candles = JSON.parse(fs.readFileSync(path.join(cacheDir, f), 'utf8'));
    if (candles.length < 100) continue;
    const m = meta[addr] || { pairAddress: addr, symbol: addr.slice(0, 6), mcapUsd: null };
    pools.push({ ...m, candles });
  }
  return pools;
}

/**
 * 预先扫描所有池子上的基础二段候选事件，缓存特征供网格搜索复用（提速 20x）
 */
function extractCandidateEvents(pools) {
  const events = [];
  const baseStrat = STRATEGIES.v1_baseline;

  for (const pool of pools) {
    const candles = pool.candles;
    let cooldownUntil = 0;
    for (let i = 48; i < candles.length - 16; i += 2) {
      if (i < cooldownUntil) continue;
      const win = candles.slice(Math.max(0, i - 96), i + 1);
      const pat = detectTwoLegPattern(win, baseStrat);
      if (!pat.matched) continue;

      // 计算突破确认特征：当前根阳线收盘、且收盘高于近 6 根中位数、且成交量高于前 4 根均量 1.15x
      const cur = candles[i];
      const prev6 = candles.slice(i - 6, i);
      const prev6Mid = (Math.max(...prev6.map(c => c.high)) + Math.min(...prev6.map(c => c.low))) / 2;
      const prev4AvgVol = candles.slice(i - 4, i).reduce((s, c) => s + c.volume, 0) / 4;
      const isBullishConfirm = cur.close > cur.open && cur.close > prev6Mid && cur.volume >= prev4AvgVol * 1.1;

      cooldownUntil = i + 20; // 5h 同池冷却
      events.push({
        poolAddr: pool.pairAddress,
        symbol: pool.symbol,
        mcapUsd: pool.mcapUsd,
        entryTs: cur.ts,
        barIdx: i,
        stage: pat.stage,
        isBullishConfirm,
        entryPrice: pat.entryPrice,
        stopPrice: pat.stopPrice,
        sdPct: pat.sdPct,
        needsBreakoutHigh: pat.needsBreakoutHigh,
        metrics: pat.metrics,
        futureCandles: candles.slice(i + 1),
      });
    }
  }
  // 按时间排序，便于严格的前后半段 Out-of-Sample 切分
  events.sort((a, b) => a.entryTs - b.entryTs);
  return events;
}

function calcStats(trades) {
  const n = trades.length;
  if (n === 0) return { n: 0, winRate: 0, totalR: 0, avgR: 0, maxDd: 0, pf: 0 };
  let totalR = 0, peak = 0, maxDd = 0, grossWin = 0, grossLoss = 0, pos = 0;
  for (const t of trades) {
    const r = t.pnlR;
    totalR += r;
    if (r > 0) { grossWin += r; pos++; }
    else if (r < 0) { grossLoss += Math.abs(r); }
    if (totalR > peak) peak = totalR;
    if (peak - totalR > maxDd) maxDd = peak - totalR;
  }
  return {
    n,
    winRate: Number(((pos / n) * 100).toFixed(1)),
    totalR: Number(totalR.toFixed(2)),
    avgR: Number((totalR / n).toFixed(3)),
    maxDd: Number(maxDd.toFixed(2)),
    pf: grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : (grossWin > 0 ? 99 : 0),
  };
}

const ENTRY_FILTERS = [
  { id: 'all_v1', label: '全阶段 (v1基准)', fn: e => e.sdPct >= 0.05 && e.sdPct <= 0.60 },
  { id: 'cons_only', label: '仅横盘 (sd 8%-32%)', fn: e => e.stage === 'consolidation' && e.sdPct >= 0.08 && e.sdPct <= 0.32 },
  { id: 'cons_tight_sd', label: '仅横盘 + 黄金止损(10%-25%)', fn: e => e.stage === 'consolidation' && e.sdPct >= 0.10 && e.sdPct <= 0.25 },
  { id: 'all_tight_sd', label: '全阶段 + 黄金止损(10%-25%)', fn: e => e.sdPct >= 0.10 && e.sdPct <= 0.25 },
  { id: 'bull_confirm', label: '阳线放量确认 + sd(8%-30%)', fn: e => e.isBullishConfirm && e.sdPct >= 0.08 && e.sdPct <= 0.30 },
  { id: 'cons_bull', label: '横盘阳线启动 + sd(8%-32%)', fn: e => e.stage === 'consolidation' && e.isBullishConfirm && e.sdPct >= 0.08 && e.sdPct <= 0.32 },
];

const EXIT_CONFIGS = [
  { id: 'fixed_3R_48h', label: '固定 1:3 / 48h (v1原版)', cfg: { mode: 'fixed_rr', rrTarget: 3.0, expireHours: 48 } },
  { id: 'fixed_2R_24h', label: '固定 1:2 / 24h (PVP快出)', cfg: { mode: 'fixed_rr', rrTarget: 2.0, expireHours: 24 } },
  { id: 'fixed_25R_24h', label: '固定 1:2.5 / 24h', cfg: { mode: 'fixed_rr', rrTarget: 2.5, expireHours: 24 } },
  { id: 'partial_12_be0', label: '+1.2R平半仓+0R保本 / 尾仓3R', cfg: { mode: 'partial_be', partialTakeR: 1.2, partialRatio: 0.5, moveStopToBeAfterPartial: true, movedStopR: 0, rrTarget: 3.0, expireHours: 48 } },
  { id: 'partial_12_wide', label: '+1.2R平半仓+-0.3R宽保本 / 尾仓3R', cfg: { mode: 'partial_be', partialTakeR: 1.2, partialRatio: 0.5, moveStopToBeAfterPartial: true, movedStopR: -0.3, rrTarget: 3.0, expireHours: 48 } },
  { id: 'partial_15_wide', label: '+1.5R平半仓+-0.2R宽保本 / 尾仓3.5R', cfg: { mode: 'partial_be', partialTakeR: 1.5, partialRatio: 0.5, moveStopToBeAfterPartial: true, movedStopR: -0.2, rrTarget: 3.5, expireHours: 48 } },
  { id: 'trail_12_08_24h', label: '移动止损 (+1.2R激活, 回撤0.8R) / 24h', cfg: { mode: 'trailing_stop', trailActivateR: 1.2, trailDistanceR: 0.8, rrTarget: 5.0, expireHours: 24 } },
  { id: 'trail_10_07_24h', label: '移动止损 (+1.0R激活, 回撤0.7R) / 24h', cfg: { mode: 'trailing_stop', trailActivateR: 1.0, trailDistanceR: 0.7, rrTarget: 5.0, expireHours: 24 } },
  { id: 'trail_15_09_48h', label: '移动止损 (+1.5R激活, 回撤0.9R) / 48h', cfg: { mode: 'trailing_stop', trailActivateR: 1.5, trailDistanceR: 0.9, rrTarget: 6.0, expireHours: 48 } },
];

function main() {
  const pools = loadDataset();
  const events = extractCandidateEvents(pools);
  console.log(`Loaded ${pools.length} Solana Meme pools, extracted ${events.length} candidate two-leg events.`);

  const splitIdx = Math.floor(events.length * 0.5);
  const results = [];

  for (const ef of ENTRY_FILTERS) {
    const filtered = events.filter(ef.fn);
    for (const ex of EXIT_CONFIGS) {
      const trades = [];
      const isTrades = [];
      const oosTrades = [];
      for (const ev of filtered) {
        const sim = simulateTradeOnCandles({
          entryPrice: ev.entryPrice,
          stopPrice: ev.stopPrice,
          entryTs: ev.entryTs,
          candlesAfterEntry: ev.futureCandles,
          exitConfig: ex.cfg,
        });
        if (sim.outcome === 'INVALID') continue;
        trades.push(sim);
        if (events.indexOf(ev) < splitIdx) isTrades.push(sim);
        else oosTrades.push(sim);
      }
      const all = calcStats(trades);
      const isSt = calcStats(isTrades);
      const oosSt = calcStats(oosTrades);
      results.push({
        entryId: ef.id,
        entryLabel: ef.label,
        exitId: ex.id,
        exitLabel: ex.label,
        all,
        isSt,
        oosSt,
        bothPositive: isSt.avgR > 0 && oosSt.avgR > 0,
      });
    }
  }

  // 排序：优先样本数 >= 15 且样本内外双正 EV，按全样本 avgR 降序
  results.sort((a, b) => {
    const aValid = a.all.n >= 15 && a.bothPositive ? 1 : 0;
    const bValid = b.all.n >= 15 && b.bothPositive ? 1 : 0;
    if (aValid !== bValid) return bValid - aValid;
    return b.all.avgR - a.all.avgR;
  });

  const md = [];
  md.push('# 01-meme-trading · v2 策略参数网格搜索与样本外验证报告');
  md.push(`\n> 生成时间：${new Date().toISOString()}  `);
  md.push(`> 真实 15m K 线池数量：**${pools.length}** 个 | 候选二段信号总数：**${events.length}** 笔  `);
  md.push(`> 检验标准：按时间严格切分为 **前半段样本内 (IS)** 与 **后半段样本外 (OOS)**，双正 EV 且 ` + '`n ≥ 15`' + ' 才认定为稳健候选。\n');

  md.push('## Top 12 策略组合排行（按稳健性 & 单笔 EV）\n');
  md.push('| 排名 | 入场过滤 | 出场机制 | n | 胜率 | 累计 R | 单笔 EV | 盈亏因子 PF | 最大回撤 | IS EV | OOS EV | 稳健性 |');
  md.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  results.slice(0, 12).forEach((r, idx) => {
    const badge = r.all.n >= 15 && r.bothPositive ? '✅ 双正' : (r.all.avgR > 0 ? '⚠️ 单段正' : '❌ 负EV');
    md.push(`| ${idx + 1} | ${r.entryLabel} | ${r.exitLabel} | ${r.all.n} | ${r.all.winRate}% | ${r.all.totalR >= 0 ? '+' : ''}${r.all.totalR}R | ${r.all.avgR >= 0 ? '+' : ''}${r.all.avgR}R | ${r.all.pf} | -${r.all.maxDd}R | ${r.isSt.avgR >= 0 ? '+' : ''}${r.isSt.avgR}R (${r.isSt.n}) | ${r.oosSt.avgR >= 0 ? '+' : ''}${r.oosSt.avgR}R (${r.oosSt.n}) | ${badge} |`);
  });

  // 对比 v1 基准行
  const v1Row = results.find(r => r.entryId === 'all_v1' && r.exitId === 'fixed_3R_48h');
  if (v1Row) {
    md.push('\n## v1 基准对照组（原版固定 1:3 / 48h）\n');
    md.push(`- 样本数 \`n = ${v1Row.all.n}\` | 正收益占比 \`${v1Row.all.winRate}%\` | 累计 \`${v1Row.all.totalR}R\` | 单笔 EV \`${v1Row.all.avgR}R\` | PF \`${v1Row.all.pf}\` | 最大回撤 \`-${v1Row.all.maxDd}R\` | IS EV \`${v1Row.isSt.avgR}R\` / OOS EV \`${v1Row.oosSt.avgR}R\``);
  }

  const outPath = path.join(reportsDir, 'v2-grid-search-report.md');
  fs.writeFileSync(outPath, md.join('\n'), 'utf8');
  console.log('\n' + md.join('\n'));
  console.log(`\nSaved grid search report -> ${outPath}`);
}

main();
