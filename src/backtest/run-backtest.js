/**
 * 01-meme-trading · 回测与多维 EV 拆解引擎
 *
 * 功能:
 *   1. 对从 Muse 历史对话提取的台账 (data/muse_ledger.json) 进行多维 EV 拆解与 v1 vs v2 过滤对比
 *   2. 对可获取 15m K 线的真实代币进行逐根 K 线回放（对比 v1 固定 1:3 vs v2 分批止盈+保本移动止损）
 *   3. 自动生成可读报告 -> reports/backtest-report-latest.md
 *
 * 用法:
 *   node src/backtest/run-backtest.js                # 默认：台账分析 + 尝试拉取在线 K 线回测（前 15 个 CA）
 *   node src/backtest/run-backtest.js --offline      # 仅跑离线台账分析 + 本地缓存 K 线回测
 *   node src/backtest/run-backtest.js --max-ca 30    # 指定拉取回测的 CA 数量上限
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { STRATEGIES } from '../config.js';
import { extractMuseLedger } from '../data/extract-muse-ledger.js';
import { fetchTokenByCA, fetchPoolOHLCV15m } from '../data/market-api.js';
import { detectTwoLegPattern } from '../strategy/twoleg-detector.js';
import { simulateTradeOnCandles } from '../strategy/exit-simulator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');
const dataDir = path.join(projectRoot, 'data');
const reportsDir = path.join(projectRoot, 'reports');

function summarizeTrades(trades) {
  const n = trades.length;
  if (n === 0) return { n: 0, wins: 0, losses: 0, partials: 0, expired: 0, winRate: 0, totalR: 0, avgR: 0, maxDrawdownR: 0 };
  let wins = 0, losses = 0, partials = 0, expired = 0;
  let totalR = 0, peakR = 0, maxDd = 0;
  for (const t of trades) {
    const r = t.pnlR ?? 0;
    totalR += r;
    if (totalR > peakR) peakR = totalR;
    if (peakR - totalR > maxDd) maxDd = peakR - totalR;
    if (t.outcome === 'WIN') wins++;
    else if (t.outcome === 'LOSS') losses++;
    else if (t.outcome === 'PARTIAL_BE' || t.outcome === 'PARTIAL_EXPIRED') partials++;
    else expired++;
  }
  const positiveTrades = trades.filter(t => (t.pnlR ?? 0) > 0).length;
  const closed = trades.filter(t => t.outcome !== 'OPEN').length || 1;
  return {
    n,
    wins,
    losses,
    partials,
    expired,
    winRate: Number(((positiveTrades / closed) * 100).toFixed(1)),
    totalR: Number(totalR.toFixed(2)),
    avgR: Number((totalR / n).toFixed(3)),
    maxDrawdownR: Number(maxDd.toFixed(2)),
  };
}

function mcapBand(mcap) {
  if (!mcap) return 'unknown';
  if (mcap < 200_000) return '<$200K';
  if (mcap < 500_000) return '$200K-$500K (黄金带)';
  if (mcap < 1_000_000) return '$500K-$1M';
  if (mcap < 3_000_000) return '$1M-$3M';
  return '>$3M';
}

function sdBand(sd) {
  if (sd == null) return 'unknown';
  if (sd <= 0.15) return '≤15%';
  if (sd <= 0.25) return '15%-25%';
  if (sd <= 0.32) return '25%-32%';
  if (sd <= 0.45) return '32%-45%';
  return '>45%';
}

function groupStats(items, keyFn) {
  const map = new Map();
  for (const it of items) {
    const k = keyFn(it);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(it);
  }
  const rows = [];
  for (const [k, arr] of map.entries()) {
    rows.push({ key: k, ...summarizeTrades(arr) });
  }
  return rows.sort((a, b) => b.n - a.n);
}

function formatTable(headers, rows) {
  const sep = headers.map(() => '---');
  return [
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map(r => `| ${r.join(' | ')} |`),
  ].join('\n');
}

/**
 * 在真实 15m K 线上滑动窗口扫描信号，并用 v1 / v2 / v2_tp15_be 三套出场规则同场回测
 */
function runRollingKlineBacktest(tokenLabel, candles, strategies) {
  const results = {};
  for (const sName of Object.keys(strategies)) results[sName] = [];

  // 每隔 4 根 15m (1小时) 检查一次形态，同币冷却 24 根 (6小时)
  let cooldownUntil = 0;
  for (let i = 48; i < candles.length - 12; i += 4) {
    if (i < cooldownUntil) continue;
    const window = candles.slice(Math.max(0, i - 96), i + 1);
    const pat = detectTwoLegPattern(window, strategies.v1_baseline);
    if (!pat.matched) continue;

    const future = candles.slice(i + 1);
    const entryTs = candles[i].ts;
    cooldownUntil = i + 24; // 6h 去重

    for (const [sName, strat] of Object.entries(strategies)) {
      // 应用策略的阶段与止损距离过滤
      if (!strat.filters.allowedStages.includes(pat.stage)) continue;
      if (pat.sdPct < strat.filters.minStopDistPct || pat.sdPct > strat.filters.maxStopDistPct) continue;

      const sim = simulateTradeOnCandles({
        entryPrice: pat.entryPrice,
        stopPrice: pat.stopPrice,
        entryTs,
        candlesAfterEntry: future,
        exitConfig: strat.exit,
      });
      if (sim.outcome !== 'INVALID') {
        results[sName].push({
          token: tokenLabel,
          entryTs,
          stage: pat.stage,
          sdPct: pat.sdPct,
          ...sim,
        });
      }
    }
  }
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const offline = args.includes('--offline');
  const maxCaIdx = args.indexOf('--max-ca');
  const maxCa = maxCaIdx >= 0 ? parseInt(args[maxCaIdx + 1], 10) || 15 : 15;

  // 1. 提取/加载 Muse 历史台账
  const ledgerPath = path.join(dataDir, 'muse_ledger.json');
  const ledger = fs.existsSync(ledgerPath)
    ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
    : extractMuseLedger();

  const settled = ledger.filter(x => x.outcome !== 'OPEN');
  const v2Filtered = settled.filter(x => {
    const f = STRATEGIES.v2_refactored.filters;
    if (x.entryMcap && (x.entryMcap < f.minMcapUsd || x.entryMcap > f.maxMcapUsd)) return false;
    if (x.stage !== 'unknown' && !f.allowedStages.includes(x.stage)) return false;
    if (f.excludedHotSources.includes(x.hotSrc)) return false;
    if (x.sdPct != null && (x.sdPct < f.minStopDistPct || x.sdPct > f.maxStopDistPct)) return false;
    return true;
  });

  // 2. K 线回放回测（合并台账 CA + 对话切片中全部历史 Solana pump CA）
  const uniqueCas = [];
  const seenCa = new Set();
  for (const r of [...ledger].reverse()) {
    if (r.ca && !seenCa.has(r.ca)) {
      seenCa.add(r.ca);
      uniqueCas.push({ ca: r.ca, symbol: r.symbol });
    }
  }
  const excerptsPath = path.join(projectRoot, 'docs', 'muse-conversation-excerpts.md');
  if (fs.existsSync(excerptsPath)) {
    const rawExcerpts = fs.readFileSync(excerptsPath, 'utf8');
    for (const m of rawExcerpts.matchAll(/\b([1-9A-HJ-NP-Za-km-z]{32,44}pump)\b/g)) {
      const ca = m[1];
      if (!seenCa.has(ca)) {
        seenCa.add(ca);
        uniqueCas.push({ ca, symbol: ca.slice(0, 6) });
      }
    }
  }

  const klineBacktest = {
    v1_baseline: [],
    v2_refactored: [],
    v2_partial_wide_be: [],
  };
  let fetchedTokens = 0;
  let failedTokens = 0;

  const targetCas = uniqueCas.slice(0, maxCa);
  if (!offline && targetCas.length > 0) {
    console.log(`Fetching 15m OHLCV for up to ${targetCas.length} historical CAs...`);
    for (const item of targetCas) {
      try {
        const meta = await fetchTokenByCA(item.ca);
        if (!meta || !meta.pairAddress) {
          failedTokens++;
          continue;
        }
        const candles = await fetchPoolOHLCV15m(meta.pairAddress, { limit: 300, useCache: true });
        if (!candles || candles.length < 60) {
          failedTokens++;
          continue;
        }
        fetchedTokens++;
        const res = runRollingKlineBacktest(meta.symbol || item.symbol, candles, STRATEGIES);
        for (const k of Object.keys(klineBacktest)) {
          klineBacktest[k].push(...res[k]);
        }
        // 轻微限频防止触发免费 API 429
        await new Promise(r => setTimeout(r, 350));
      } catch (err) {
        failedTokens++;
      }
    }
  } else {
    // 离线模式：尝试读取已有本地缓存的 K 线文件
    const cacheDir = path.join(dataDir, 'ohlcv_cache');
    if (fs.existsSync(cacheDir)) {
      for (const f of fs.readdirSync(cacheDir).filter(x => x.endsWith('_15m.json'))) {
        const candles = JSON.parse(fs.readFileSync(path.join(cacheDir, f), 'utf8'));
        if (candles.length >= 60) {
          fetchedTokens++;
          const res = runRollingKlineBacktest(f.slice(0, 8), candles, STRATEGIES);
          for (const k of Object.keys(klineBacktest)) {
            klineBacktest[k].push(...res[k]);
          }
        }
      }
    }
  }

  // 3. 组装 Markdown 回测报告
  const lines = [];
  lines.push('# 01-meme-trading · 二段策略 v1 vs v2 回测与 EV 拆解报告');
  lines.push(`\n> 生成时间：${new Date().toISOString()}  `);
  lines.push(`> 历史台账解析样本：共 ${ledger.length} 条信号（其中带明确结算结果 ${settled.length} 条，唯一 CA ${uniqueCas.length} 个）\n`);

  lines.push('## 1. 历史台账解析统计（Muse 对话还原）\n');
  const allStat = summarizeTrades(settled);
  const v2Stat = summarizeTrades(v2Filtered);
  lines.push(formatTable(
    ['口径', '样本数 n', '胜/负/过期', '正收益胜率', '累计 R', '单笔 EV (R)', '最大回撤 (R)'],
    [
      ['已还原全部已结算信号', allStat.n, `${allStat.wins}/${allStat.losses}/${allStat.expired}`, `${allStat.winRate}%`, `${allStat.totalR >= 0 ? '+' : ''}${allStat.totalR}R`, `${allStat.avgR >= 0 ? '+' : ''}${allStat.avgR}R`, `-${allStat.maxDrawdownR}R`],
      ['套用 v2 硬过滤后（$200K-$5M / 仅横盘 / 剔除both / sd 8%-32%）', v2Stat.n, `${v2Stat.wins}/${v2Stat.losses}/${v2Stat.expired}`, `${v2Stat.winRate}%`, `${v2Stat.totalR >= 0 ? '+' : ''}${v2Stat.totalR}R`, `${v2Stat.avgR >= 0 ? '+' : ''}${v2Stat.avgR}R`, `-${v2Stat.maxDrawdownR}R`],
    ]
  ));

  lines.push('\n### 按阶段拆解');
  lines.push(formatTable(
    ['阶段', 'n', '胜/负', '胜率', '累计 R', '单笔 EV'],
    groupStats(settled, x => x.stage).map(r => [r.key, r.n, `${r.wins}/${r.losses}`, `${r.winRate}%`, `${r.totalR}R`, `${r.avgR}R`])
  ));

  lines.push('\n### 按市值带拆解');
  lines.push(formatTable(
    ['市值带', 'n', '胜/负', '胜率', '累计 R', '单笔 EV'],
    groupStats(settled, x => mcapBand(x.entryMcap)).map(r => [r.key, r.n, `${r.wins}/${r.losses}`, `${r.winRate}%`, `${r.totalR}R`, `${r.avgR}R`])
  ));

  lines.push('\n### 按止损距离 (sd_pct) 拆解');
  lines.push(formatTable(
    ['止损距离', 'n', '胜/负', '胜率', '累计 R', '单笔 EV'],
    groupStats(settled, x => sdBand(x.sdPct)).map(r => [r.key, r.n, `${r.wins}/${r.losses}`, `${r.winRate}%`, `${r.totalR}R`, `${r.avgR}R`])
  ));

  lines.push('\n### 按筹码分级拆解');
  lines.push(formatTable(
    ['筹码分级', 'n', '胜/负', '胜率', '累计 R', '单笔 EV'],
    groupStats(settled, x => x.chipGrade).map(r => [r.key, r.n, `${r.wins}/${r.losses}`, `${r.winRate}%`, `${r.totalR}R`, `${r.avgR}R`])
  ));

  lines.push('\n## 2. 真实 15m K 线逐根回放对比（v1 固定 1:3 vs v2 分批+保本）\n');
  lines.push(`> 成功加载 15m K 线的历史代币：**${fetchedTokens}** 个（失败/无池：${failedTokens} 个）\n`);

  const klineRows = Object.entries(STRATEGIES).map(([k, strat]) => {
    const st = summarizeTrades(klineBacktest[k]);
    return [
      strat.label,
      st.n,
      `${st.wins} / ${st.partials} / ${st.losses} / ${st.expired}`,
      `${st.winRate}%`,
      `${st.totalR >= 0 ? '+' : ''}${st.totalR}R`,
      `${st.avgR >= 0 ? '+' : ''}${st.avgR}R`,
      `-${st.maxDrawdownR}R`,
    ];
  });
  lines.push(formatTable(
    ['策略版本', '触发信号数', '全胜 / 分批保本 / 止损 / 过期', '正收益占比', '累计 R', '单笔 EV', '最大回撤'],
    klineRows
  ));

  const reportPath = path.join(reportsDir, 'backtest-report-latest.md');
  fs.writeFileSync(reportPath, lines.join('\n'), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'kline_backtest_trades.json'), JSON.stringify(klineBacktest, null, 2), 'utf8');

  console.log('\n' + lines.join('\n'));
  console.log(`\nReport saved to: ${reportPath}`);
}

main().catch(err => {
  console.error('Backtest error:', err);
  process.exit(1);
});
