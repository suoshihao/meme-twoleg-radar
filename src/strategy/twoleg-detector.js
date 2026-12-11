/**
 * 确定性二段形态检测器 + 筹码评分 + 入场过滤引擎
 * 输入: 升序 15m K 线数组 + 代币元数据 + 可选筹码 C/D 数据 + 策略配置
 * 输出: 标准化的信号判定结果（含是否通过过滤、原因、入场/止损/目标价格与市值）
 */

/**
 * 筹码拖底分级（对应 Muse 原版 14% 承接线 + v2 脏数据/Bundler 校验）
 */
export function evaluateChipSupport(chipData, strategy) {
  if (!chipData || chipData.cPct == null || chipData.dPct == null) {
    return { grade: 'unknown', passStrong: false, reason: '缺少前100筹码数据' };
  }
  const { thresholdPct, minCoveragePct } = strategy.chip;
  const maxBundlerPct = strategy.filters.maxBundlerPct ?? 100;

  // 防止 11-24 那种接口异常导致 D=0 的脏数据
  if (chipData.coveragePct != null && chipData.coveragePct < minCoveragePct) {
    return { grade: 'invalid_data', passStrong: false, reason: `筹码覆盖率过低(${chipData.coveragePct}% < ${minCoveragePct}%)` };
  }
  if (chipData.bundlerPct != null && chipData.bundlerPct > maxBundlerPct) {
    return { grade: 'high_bundler', passStrong: false, reason: `Bundler占比过高(${chipData.bundlerPct}% > ${maxBundlerPct}%)` };
  }

  const cPass = chipData.cPct >= thresholdPct;
  const dPass = chipData.dPct >= thresholdPct;
  const belowMajority = chipData.belowPct == null ? true : chipData.belowPct >= (chipData.abovePct ?? 0);

  if (cPass && dPass && belowMajority) {
    return { grade: 'strong', passStrong: true, reason: `双过线(C=${chipData.cPct}%, D=${chipData.dPct}%)且下方筹码占优` };
  }
  if (dPass) return { grade: 'single_d', passStrong: false, reason: `单边D过线(D=${chipData.dPct}%)` };
  if (cPass) return { grade: 'single_c', passStrong: false, reason: `单边C过线(C=${chipData.cPct}%)` };
  return { grade: 'weak', passStrong: false, reason: `双不过线(C=${chipData.cPct}%, D=${chipData.dPct}%)` };
}

/**
 * 确定性三段形态与回调横盘检测（基于 15m 已收盘 K 线）
 * 结构: Leg1 低点 -> Leg1 高点 (≥1.5x) -> 回撤低点 (≥25%) -> 回调横盘/回升
 */
export function detectTwoLegPattern(candles, strategy) {
  if (!candles || candles.length < 24) {
    return { matched: false, reason: 'K线数量不足(<24根15m)' };
  }

  const { minLeg1Multiple, minPullbackPct, minConsolidationCandles15m, volumeShrinkRatio, stopBufferPct } = strategy.pattern;
  const lookback = candles.slice(-96); // 最近 24 小时 (96 根 15m)
  const n = lookback.length;
  const last = lookback[n - 1];

  // 1. 寻找局部最高点 (前高)，要求不能在最后 4 根内（必须有回撤空间）
  let peakIdx = -1;
  let peakPrice = -Infinity;
  for (let i = 4; i < n - 4; i++) {
    if (lookback[i].high > peakPrice) {
      peakPrice = lookback[i].high;
      peakIdx = i;
    }
  }
  if (peakIdx < 4) return { matched: false, reason: '未找到有效前高' };

  // 2. 寻找前高之前的起涨低点 (Leg1 起点)
  let baseLow = Infinity;
  let baseIdx = 0;
  for (let i = 0; i < peakIdx; i++) {
    if (lookback[i].low < baseLow) {
      baseLow = lookback[i].low;
      baseIdx = i;
    }
  }
  const leg1Multiple = peakPrice / baseLow;
  if (leg1Multiple < minLeg1Multiple) {
    return { matched: false, reason: `拉升倍数不足(${leg1Multiple.toFixed(2)}x < ${minLeg1Multiple}x)` };
  }

  // 3. 寻找前高之后的回撤低点
  let pbLow = Infinity;
  let pbIdx = peakIdx + 1;
  for (let i = peakIdx + 1; i < n; i++) {
    if (lookback[i].low < pbLow) {
      pbLow = lookback[i].low;
      pbIdx = i;
    }
  }
  const pullbackPct = (peakPrice - pbLow) / peakPrice;
  if (pullbackPct < minPullbackPct) {
    return { matched: false, reason: `回撤深度不足(${(pullbackPct * 100).toFixed(1)}% < ${minPullbackPct * 100}%)` };
  }

  // 如果最后一根刚好创了回撤新低，说明仍在自由落体
  if (pbIdx >= n - 2) {
    return { matched: false, reason: '仍在下探回撤低点（自由落体）' };
  }

  // 4. 判断阶段：回调横盘 vs 拉升中
  const afterPb = lookback.slice(pbIdx);
  const reboundPct = (last.close - pbLow) / pbLow;

  // 计算横盘窗口（最近 minConsolidationCandles15m 根）
  const consLen = Math.min(minConsolidationCandles15m, afterPb.length);
  const consCandles = lookback.slice(n - consLen);
  const consLow = Math.min(...consCandles.map(c => c.low));
  const consHigh = Math.max(...consCandles.map(c => c.high));
  const consRangePct = (consHigh - consLow) / consLow;

  // 对比横盘期均量 vs 拉升+回撤期均量
  const preVolCandles = lookback.slice(baseIdx, Math.max(baseIdx + 1, n - consLen));
  const preAvgVol = preVolCandles.reduce((s, c) => s + c.volume, 0) / Math.max(1, preVolCandles.length);
  const consAvgVol = consCandles.reduce((s, c) => s + c.volume, 0) / Math.max(1, consCandles.length);
  const volRatio = preAvgVol > 0 ? consAvgVol / preAvgVol : 1;

  // 判定是否为「回调横盘」：
  // 1) 回撤低点后已走完 ≥ minConsolidationCandles15m 根
  // 2) 横盘低点不破回撤低点
  // 3) 横盘振幅收敛 (≤ 28%) 且缩量 (volRatio ≤ volumeShrinkRatio)
  const isConsolidation =
    afterPb.length >= minConsolidationCandles15m &&
    consLow >= pbLow * 0.995 &&
    consRangePct <= 0.28 &&
    volRatio <= volumeShrinkRatio;

  const stage = isConsolidation ? 'consolidation' : (reboundPct >= 0.12 ? 'rally' : 'weak_rebound');
  if (stage === 'weak_rebound') {
    return { matched: false, reason: '尚未形成有效回升或缩量横盘' };
  }

  const entryPrice = last.close;
  const anchorLow = isConsolidation ? consLow : pbLow;
  const stopPrice = anchorLow * (1 - stopBufferPct);
  const sdPct = (entryPrice - stopPrice) / entryPrice;
  const rr = strategy.exit.rrTarget || 3.0;
  const targetPrice = entryPrice + (entryPrice - stopPrice) * rr;

  return {
    matched: true,
    stage,
    entryPrice,
    stopPrice,
    targetPrice,
    sdPct: Number(sdPct.toFixed(4)),
    needsBreakoutHigh: targetPrice > peakPrice,
    metrics: {
      leg1Multiple: Number(leg1Multiple.toFixed(2)),
      pullbackPct: Number((pullbackPct * 100).toFixed(1)),
      reboundPct: Number((reboundPct * 100).toFixed(1)),
      consRangePct: Number((consRangePct * 100).toFixed(1)),
      volRatio: Number(volRatio.toFixed(2)),
      peakPrice,
      pbLow,
      consLow,
    },
  };
}

/**
 * 综合硬过滤判定（市值带 / 币龄 / 流动性 / 阶段 / 止损距离 / 来源 / 筹码）
 */
export function evaluateSignalFilters({ tokenMeta, pattern, chipEval, hotSrc = 'unknown' }, strategy) {
  const f = strategy.filters;
  const reasons = [];

  if (tokenMeta.mcapUsd < f.minMcapUsd || tokenMeta.mcapUsd > f.maxMcapUsd) {
    reasons.push(`市值不在区间($${Math.round(tokenMeta.mcapUsd / 1000)}K, 要求 $${f.minMcapUsd / 1000}K-$${f.maxMcapUsd / 1000}K)`);
  }
  if (tokenMeta.ageHours != null) {
    if (tokenMeta.ageHours < f.minAgeHours || tokenMeta.ageHours > f.maxAgeDays * 24) {
      reasons.push(`币龄不符(${tokenMeta.ageHours.toFixed(1)}h)`);
    }
  }
  if (tokenMeta.volume24hUsd < f.minVolume24hUsd) {
    reasons.push(`24h成交量不足($${Math.round(tokenMeta.volume24hUsd / 1000)}K)`);
  }
  if (tokenMeta.liquidityUsd < f.minLiquidityUsd) {
    reasons.push(`流动性不足($${Math.round(tokenMeta.liquidityUsd / 1000)}K)`);
  }
  if (!f.allowedStages.includes(pattern.stage)) {
    reasons.push(`阶段不符(${pattern.stage}, 仅允许 ${f.allowedStages.join('/')})`);
  }
  if (f.excludedHotSources.includes(hotSrc)) {
    reasons.push(`拥挤来源剔除(${hotSrc})`);
  }
  if (pattern.sdPct < f.minStopDistPct || pattern.sdPct > f.maxStopDistPct) {
    reasons.push(`止损距离超限(${(pattern.sdPct * 100).toFixed(1)}%, 要求 ${f.minStopDistPct * 100}%-${f.maxStopDistPct * 100}%)`);
  }
  if (f.requireStrongChip && chipEval && !chipEval.passStrong) {
    reasons.push(`筹码非强档(${chipEval.reason})`);
  }

  const inGoldenBand =
    f.goldenBandUsd &&
    tokenMeta.mcapUsd >= f.goldenBandUsd[0] &&
    tokenMeta.mcapUsd <= f.goldenBandUsd[1];

  return {
    executable: reasons.length === 0,
    inGoldenBand: Boolean(inGoldenBand),
    reasons,
  };
}
