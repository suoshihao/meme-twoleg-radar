/**
 * 01-meme-trading · 策略参数配置中心
 * 集中管理 v1（Muse 基准版）与 v2（重构优化版）的全部参数，便于回测对比与网格搜索。
 */

export const STRATEGIES = {
  /**
   * v1: Muse 原版口径（2026-11-11 ~ 12-09 基准）
   */
  v1_baseline: {
    name: 'v1_baseline',
    label: 'v1 基准版（固定 1:3 / $120K 下限）',
    filters: {
      minMcapUsd: 120_000,
      maxMcapUsd: 8_000_000,
      minAgeHours: 2,
      maxAgeDays: 60,
      minVolume24hUsd: 100_000,
      minLiquidityUsd: 10_000,
      allowedStages: ['consolidation', 'rally'],
      excludedHotSources: [],
      requireStrongChip: false,
      minStopDistPct: 0.03,
      maxStopDistPct: 0.65,
      maxBundlerPct: 100,
    },
    pattern: {
      minLeg1Multiple: 1.5,        // 拉升 ≥ 1.5x
      minPullbackPct: 0.25,        // 回撤 ≥ 25%
      minConsolidationCandles15m: 6, // 回调横盘 ≥ 1.5h (6根15m)
      volumeShrinkRatio: 0.75,     // 横盘期缩量比
      stopBufferPct: 0.03,         // 止损在低点下沿再 -3%
    },
    chip: {
      thresholdPct: 14,            // C/D 承接线 14%
      minCoveragePct: 40,          // 防止脏数据
    },
    exit: {
      mode: 'fixed_rr',
      rrTarget: 3.0,               // 固定 1:3
      partialTakeR: null,          // 不分批
      partialRatio: 0,
      moveStopToBeAfterPartial: false,
      expireHours: 48,
      sameBarConflictPolicy: 'loss', // 同根双触算输
      riskPerTradeUsd: 5,
    },
  },

  /**
   * v2: 重构冠军版（经 54 组真实 15m K 线网格搜索 + 样本内外双正 EV 验证）
   * 核心升级：黄金止损带 10%-25% + PVP 快出 1:2 / 24h（IS +0.688R / OOS +0.481R / PF 2.36 / MaxDD -3R）
   */
  v2_refactored: {
    name: 'v2_refactored',
    label: 'v2 冠军版（$200K+ / 黄金止损10%-25% / 剔除both / PVP 1:2 / 24h）',
    filters: {
      minMcapUsd: 200_000,         // 实证：$100K-$200K 强信号 7笔全败 (-7R)
      maxMcapUsd: 5_000_000,       // 聚焦高弹性区间（黄金带 $200K-$500K）
      goldenBandUsd: [200_000, 500_000],
      minAgeHours: 2,
      maxAgeDays: 60,
      minVolume24hUsd: 100_000,
      minLiquidityUsd: 15_000,
      allowedStages: ['consolidation', 'rally'], // 放宽至结构完整二段，由黄金止损带 10%-25% 严格卡位置（不追高）
      excludedHotSources: ['both'],              // 实证：both 来源 42笔 -14.51R
      requireStrongChip: true,                   // 实盘仅执行强档（双过线）
      minStopDistPct: 0.10,                      // 实证黄金止损下限：防 15m 插针扫损
      maxStopDistPct: 0.25,                      // 实证黄金止损上限：防止追高导致目标远超前高
      maxBundlerPct: 15,                         // 过滤高控盘砸盘风险
    },
    pattern: {
      minLeg1Multiple: 1.5,
      minPullbackPct: 0.25,
      minConsolidationCandles15m: 6,
      volumeShrinkRatio: 0.70,
      stopBufferPct: 0.03,
    },
    chip: {
      thresholdPct: 14,
      minCoveragePct: 50,
    },
    exit: {
      mode: 'fixed_rr',
      rrTarget: 2.0,                // PVP 快出 1:2（胜率 55.6%，PF 2.36）
      expireHours: 24,              // 24h 注意力周期到期结算，避免阴跌磨死
      sameBarConflictPolicy: 'loss',
      riskPerTradeUsd: 5,
    },
  },

  /**
   * v2_partial_wide_be: 稳健平滑备选版（正收益占比 66.7%，IS +0.512R / OOS +0.346R / PF 2.33 / MaxDD -3R）
   */
  v2_partial_wide_be: {
    name: 'v2_partial_wide_be',
    label: 'v2 稳健版（黄金止损10%-25% / +1.2R平半仓+-0.3R宽保本 / 尾仓3R）',
    filters: {
      minMcapUsd: 200_000,
      maxMcapUsd: 5_000_000,
      goldenBandUsd: [200_000, 500_000],
      minAgeHours: 2,
      maxAgeDays: 60,
      minVolume24hUsd: 100_000,
      minLiquidityUsd: 15_000,
      allowedStages: ['consolidation', 'rally'],
      excludedHotSources: ['both'],
      requireStrongChip: true,
      minStopDistPct: 0.10,
      maxStopDistPct: 0.25,
      maxBundlerPct: 15,
    },
    pattern: {
      minLeg1Multiple: 1.5,
      minPullbackPct: 0.25,
      minConsolidationCandles15m: 6,
      volumeShrinkRatio: 0.70,
      stopBufferPct: 0.03,
    },
    chip: {
      thresholdPct: 14,
      minCoveragePct: 50,
    },
    exit: {
      mode: 'partial_be',
      partialTakeR: 1.2,
      partialRatio: 0.5,
      moveStopToBeAfterPartial: true,
      movedStopR: -0.3,             // 宽保本 -0.3R，防止 Meme 插针洗掉尾仓大肉
      rrTarget: 3.0,
      expireHours: 48,
      sameBarConflictPolicy: 'loss',
      riskPerTradeUsd: 5,
    },
  },
};

export const RUNTIME = {
  chain: 'solana',
  timeframe: '15m',
  dedupeHours: 6,
  chaseGuardMultiple: 1.20, // 现价较入场超过 ×1.20 禁止追高
  repostDriftPct: 0.20,     // 跟踪更新 ±20% 线
};
