/**
 * 基于 15m OHLCV 的确定性成交量筹码分布引擎 (Volume-at-Price / Cost-Basis Profile)
 *
 * 彻底解决外部 GMGN 前 100 持仓接口易挂 / 出现 D=0 脏数据的问题：
 *   - 0 额外网络请求，永不超时，确定性计算
 *   - 精确还原「现价 ±25% (C)」、「现价下方 25%-75% (D)」、「上方套牢盘」、「下方获利盘」与「主力成本峰 POC / 支撑阻力墙」
 */

export function computeVolumeProfile(candles, { currentPrice = null, thresholdPct = 14, bins = 40 } = {}) {
  if (!candles || candles.length < 20) {
    return { valid: false, reason: 'K线不足无法计算筹码分布' };
  }

  const refPrice = currentPrice || candles[candles.length - 1].close;
  let minP = Infinity;
  let maxP = -Infinity;
  let totalVol = 0;
  let weightedPriceSum = 0;

  // 汇总价格区间与 VWAP（加权平均成本）
  for (const c of candles) {
    if (c.low < minP) minP = c.low;
    if (c.high > maxP) maxP = c.high;
    const typical = (c.high + c.low + c.close) / 3;
    const v = Math.max(0, c.volume || 0);
    totalVol += v;
    weightedPriceSum += typical * v;
  }

  if (totalVol <= 0 || maxP <= minP) {
    return { valid: false, reason: '成交量为0或价格无波动' };
  }

  const vwap = weightedPriceSum / totalVol;
  const binSize = (maxP - minP) / bins;
  const buckets = Array.from({ length: bins }, (_, i) => ({
    priceLow: minP + i * binSize,
    priceHigh: minP + (i + 1) * binSize,
    priceMid: minP + (i + 0.5) * binSize,
    volume: 0,
  }));

  // 将每根 K 线的成交量按典型价落入对应价格分桶
  let volC = 0;      // 现价 ±25% 内
  let volD = 0;      // 现价下方 25%–75% (即 0.25*P ~ 0.75*P)
  let volBelow = 0;  // 现价下方 (< P)
  let volAbove = 0;  // 现价上方 (> P)

  for (const c of candles) {
    const typical = (c.high + c.low + c.close) / 3;
    const v = Math.max(0, c.volume || 0);
    const bIdx = Math.min(bins - 1, Math.max(0, Math.floor((typical - minP) / binSize)));
    buckets[bIdx].volume += v;

    if (typical >= refPrice * 0.75 && typical <= refPrice * 1.25) volC += v;
    if (typical >= refPrice * 0.25 && typical < refPrice * 0.75) volD += v;
    if (typical < refPrice) volBelow += v;
    else volAbove += v;
  }

  const vpC = Number(((volC / totalVol) * 100).toFixed(1));
  const vpD = Number(((volD / totalVol) * 100).toFixed(1));
  const belowPct = Number(((volBelow / totalVol) * 100).toFixed(1));
  const abovePct = Number(((volAbove / totalVol) * 100).toFixed(1));

  // 找主力成本峰 (POC) 与前 3 大筹码墙
  const sortedBuckets = [...buckets]
    .map(b => ({ ...b, pct: Number(((b.volume / totalVol) * 100).toFixed(1)) }))
    .sort((a, b) => b.volume - a.volume);
  const poc = sortedBuckets[0];
  const topWalls = sortedBuckets.slice(0, 3).map(b => ({
    price: Number(b.priceMid.toPrecision(5)),
    pct: b.pct,
    side: b.priceMid <= refPrice ? 'support' : 'resistance',
  }));

  // 托底评级（严格沿用你的 14% 承接线口径）
  const cPass = vpC >= thresholdPct;
  const dPass = vpD >= thresholdPct;
  const belowMajority = belowPct >= abovePct;

  let grade = 'weak';
  if (cPass && dPass && belowMajority) grade = 'strong';
  else if (cPass && dPass) grade = 'ok_dual';
  else if (dPass && belowMajority) grade = 'single_d';
  else if (cPass && belowMajority) grade = 'single_c';

  return {
    valid: true,
    grade,
    passStrong: grade === 'strong',
    passSupport: grade === 'strong' || grade === 'single_d' || grade === 'single_c',
    vpC,
    vpD,
    belowPct,
    abovePct,
    vwap: Number(vwap.toPrecision(5)),
    vwapDiffPct: Number((((refPrice - vwap) / vwap) * 100).toFixed(1)),
    pocPrice: Number(poc.priceMid.toPrecision(5)),
    pocPct: poc.pct,
    topWalls,
  };
}
