/**
 * 逐根 15m K 线出场模拟器（增强版 v2）
 * 支持模式:
 *   1. fixed_rr       : 固定盈亏比止盈止损（v1 基准）
 *   2. partial_be     : 触及 partialTakeR 先平 partialRatio 仓位，剩余仓位止损移至 movedStopR（默认 0R 保本，可设 -0.3R 宽保本防洗盘），尾仓博弈 rrTarget
 *   3. trailing_stop  : 触及 trailActivateR 后启动移动止损（止损紧跟 最高浮盈R - trailDistanceR），既锁利润又吃大肉
 * 均严格遵循：同根同时触止损与止盈优先判止损（保守原则），超时按到期收盘价结算。
 */

export function simulateTradeOnCandles({ entryPrice, stopPrice, entryTs, candlesAfterEntry, exitConfig }) {
  const risk = entryPrice - stopPrice;
  if (risk <= 0 || !candlesAfterEntry || candlesAfterEntry.length === 0) {
    return { outcome: 'INVALID', pnlR: 0, barsHeld: 0, maxFavorableR: 0, maxAdverseR: 0 };
  }

  const mode = exitConfig.mode || 'fixed_rr';
  const expireMs = (exitConfig.expireHours || 48) * 3600_000;
  const fullTargetPrice = exitConfig.rrTarget ? entryPrice + risk * exitConfig.rrTarget : Infinity;
  const usePartial = mode === 'partial_be' && exitConfig.partialTakeR > 0;
  const partialPrice = usePartial ? entryPrice + risk * exitConfig.partialTakeR : null;
  const partialRatio = usePartial ? (exitConfig.partialRatio ?? 0.5) : 0;
  const movedStopR = exitConfig.movedStopR ?? 0; // 0 = 保本, -0.3 = 宽保本防插针

  const useTrail = mode === 'trailing_stop';
  const trailActivateR = exitConfig.trailActivateR ?? 1.2;
  const trailDistanceR = exitConfig.trailDistanceR ?? 0.8;

  let remainingRatio = 1.0;
  let realizedR = 0;
  let activeStop = stopPrice;
  let partialFilled = false;
  let trailActive = false;
  let maxFavR = 0;
  let maxAdvR = 0;

  for (let i = 0; i < candlesAfterEntry.length; i++) {
    const c = candlesAfterEntry[i];
    if (c.ts - entryTs > expireMs) {
      const markR = (c.close - entryPrice) / risk;
      const finalR = Number((realizedR + remainingRatio * markR).toFixed(3));
      return {
        outcome: partialFilled ? 'PARTIAL_EXPIRED' : 'EXPIRED',
        pnlR: finalR,
        barsHeld: i,
        exitTs: c.ts,
        maxFavorableR: Number(maxFavR.toFixed(2)),
        maxAdverseR: Number(maxAdvR.toFixed(2)),
      };
    }

    const barFavR = (c.high - entryPrice) / risk;
    const barAdvR = (c.low - entryPrice) / risk;
    if (barFavR > maxFavR) maxFavR = barFavR;
    if (barAdvR < maxAdvR) maxAdvR = barAdvR;

    // 1. 优先检查当前激活止损（保守原则：同根先判止损）
    if (c.low <= activeStop) {
      const stopR = (activeStop - entryPrice) / risk;
      const finalR = Number((realizedR + remainingRatio * stopR).toFixed(3));
      let outcome = 'LOSS';
      if (partialFilled) outcome = finalR > 0 ? 'PARTIAL_WIN' : 'PARTIAL_BE';
      else if (trailActive && finalR > 0) outcome = 'TRAIL_WIN';
      else if (finalR === 0) outcome = 'BE';
      return {
        outcome,
        pnlR: finalR,
        barsHeld: i + 1,
        exitTs: c.ts,
        maxFavorableR: Number(maxFavR.toFixed(2)),
        maxAdverseR: Number(maxAdvR.toFixed(2)),
      };
    }

    // 2. 分批止盈模式
    if (usePartial && !partialFilled && c.high >= partialPrice) {
      realizedR += partialRatio * exitConfig.partialTakeR;
      remainingRatio -= partialRatio;
      partialFilled = true;
      if (exitConfig.moveStopToBeAfterPartial) {
        const newStop = entryPrice + risk * movedStopR;
        if (newStop > activeStop) activeStop = newStop;
      }
    }

    // 3. 移动止损模式（在当前根确认高点后更新下一根生效的移动止损，避免未来函数）
    if (useTrail && maxFavR >= trailActivateR) {
      trailActive = true;
      const trailedStop = entryPrice + risk * (maxFavR - trailDistanceR);
      if (trailedStop > activeStop) activeStop = trailedStop;
    }

    // 4. 终极目标止盈
    if (c.high >= fullTargetPrice) {
      const finalR = Number((realizedR + remainingRatio * exitConfig.rrTarget).toFixed(3));
      return {
        outcome: 'WIN',
        pnlR: finalR,
        barsHeld: i + 1,
        exitTs: c.ts,
        maxFavorableR: Number(maxFavR.toFixed(2)),
        maxAdverseR: Number(maxAdvR.toFixed(2)),
      };
    }
  }

  const last = candlesAfterEntry[candlesAfterEntry.length - 1];
  const markR = (last.close - entryPrice) / risk;
  return {
    outcome: partialFilled ? 'PARTIAL_OPEN' : 'OPEN',
    pnlR: Number((realizedR + remainingRatio * markR).toFixed(3)),
    barsHeld: candlesAfterEntry.length,
    exitTs: last.ts,
    maxFavorableR: Number(maxFavR.toFixed(2)),
    maxAdverseR: Number(maxAdvR.toFixed(2)),
  };
}
