/**
 * 免费链上筹码与安全前置筛（RugCheck 全量报告 + DexScreener 买卖流）
 * 解决前端“形态好看但筹码烂/老鼠仓/高控盘/假量”问题，零 Token、免 API Key。
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.resolve(__dirname, '../../data/chip_cache');
if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });

export async function fetchOnchainChipAudit(ca, { maxCacheAgeMs = 30 * 60_000 } = {}) {
  const cacheFile = path.join(cacheDir, `${ca}.json`);
  if (fs.existsSync(cacheFile)) {
    const stat = fs.statSync(cacheFile);
    if (Date.now() - stat.mtimeMs < maxCacheAgeMs) {
      return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    }
  }

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const res = await fetch(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(ca)}/report`, {
      signal: ctrl.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'meme-twoleg-v3/3.0' },
    });
    if (!res.ok) throw new Error(`RugCheck HTTP ${res.status}`);
    const j = await res.json();

    // 收集已知流动性池/金库地址，计算非池 Top10 集中度
    const lpAddresses = new Set();
    for (const m of j.markets || []) {
      if (m.pubkey) lpAddresses.add(m.pubkey);
      if (m.lp?.lpMint) lpAddresses.add(m.lp.lpMint);
      if (m.mintA) lpAddresses.add(m.mintA);
      if (m.mintB) lpAddresses.add(m.mintB);
    }

    const holders = Array.isArray(j.topHolders) ? j.topHolders : [];
    // 通常第一大持仓若 >25% 且不在用户名单中大概率是 Raydium/PumpSwap LP 池子，结合 knownAccounts / lpAddresses 过滤
    const known = j.knownAccounts || {};
    const nonLpHolders = holders.filter(h => {
      if (!h.address) return false;
      if (lpAddresses.has(h.address)) return false;
      const ka = known[h.address];
      if (ka && /AMM|Pool|Raydium|Pump|Vault|Liquidity|Burn|Authority/i.test(`${ka.name || ''} ${ka.type || ''}`)) {
        return false;
      }
      return true;
    });

    // 若 knownAccounts 未标出主池，且第 1 名 > 30%（典型未标名 AMM 池），单独标注
    const top1Pct = nonLpHolders[0]?.pct ?? 0;
    const effectiveHolders = top1Pct > 30 ? nonLpHolders.slice(1) : nonLpHolders;
    const top10NonLpPct = Number(effectiveHolders.slice(0, 10).reduce((s, h) => s + (h.pct || 0), 0).toFixed(2));
    const insiderHolders = holders.filter(h => h.insider).length;
    const insiderPct = Number(holders.filter(h => h.insider).reduce((s, h) => s + (h.pct || 0), 0).toFixed(2));

    const highRisks = (j.risks || []).filter(r => r.level === 'danger' || r.level === 'error');
    const audit = {
      ca,
      fetchedAt: Date.now(),
      totalHolders: j.totalHolders || 0,
      top10NonLpPct,
      insiderHolders,
      insiderPct,
      graphInsidersDetected: j.graphInsidersDetected || 0,
      mintAuthorityRevoked: !j.mintAuthority,
      freezeAuthorityRevoked: !j.freezeAuthority,
      scoreNormalised: j.score_normalised ?? null,
      dangerRisks: highRisks.map(r => r.name || r.description),
    };

    fs.writeFileSync(cacheFile, JSON.stringify(audit, null, 2), 'utf8');
    return audit;
  } finally {
    clearTimeout(t);
  }
}

/**
 * 前端筹码与安全硬门槛评估
 */
export function evaluateFrontEndChipHealth(audit, tokenMeta) {
  const rejectReasons = [];
  const warnReasons = [];

  if (!audit) {
    return { status: 'WARN_NO_AUDIT', score: 50, rejectReasons: [], warnReasons: ['RugCheck接口暂不可用'] };
  }

  if (!audit.mintAuthorityRevoked) rejectReasons.push('Mint权限未丢弃');
  if (!audit.freezeAuthorityRevoked) rejectReasons.push('Freeze权限未丢弃');
  if (audit.totalHolders > 0 && audit.totalHolders < 250) {
    rejectReasons.push(`持币人数过少(${audit.totalHolders} < 250)`);
  }
  if (audit.top10NonLpPct > 35) {
    rejectReasons.push(`非池Top10集中度过高(${audit.top10NonLpPct}% > 35%)`);
  } else if (audit.top10NonLpPct > 25) {
    warnReasons.push(`非池Top10偏高(${audit.top10NonLpPct}%)`);
  }
  if (audit.insiderPct > 12 || audit.graphInsidersDetected >= 5) {
    rejectReasons.push(`关联老鼠仓/集群风险(insider=${audit.insiderPct}%, graph=${audit.graphInsidersDetected})`);
  }
  if (audit.dangerRisks.length > 0) {
    warnReasons.push(`高危标签: ${audit.dangerRisks.slice(0, 2).join(', ')}`);
  }

  // 结合 DexScreener 实时买卖流检查：排除纯砸盘或假量死池
  let buyRatio1h = null;
  if (tokenMeta?.txns1h) {
    const { buys, sells } = tokenMeta.txns1h;
    const total = buys + sells;
    if (total > 0) buyRatio1h = Number(((buys / total) * 100).toFixed(1));
    if (total >= 20 && buyRatio1h < 35) {
      warnReasons.push(`1h买盘偏弱(${buyRatio1h}%)`);
    }
  }

  let score = 100;
  score -= rejectReasons.length * 40;
  score -= warnReasons.length * 12;
  if (audit.top10NonLpPct <= 20) score += 5;
  if (audit.totalHolders >= 1000) score += 5;
  score = Math.max(0, Math.min(100, score));

  const status = rejectReasons.length > 0
    ? 'REJECT'
    : (score >= 80 ? 'PASS_STRONG' : 'PASS_WATCH');

  return { status, score, buyRatio1h, rejectReasons, warnReasons };
}
