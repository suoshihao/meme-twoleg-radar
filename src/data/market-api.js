/**
 * 零 Token 免费行情抓取层（DexScreener + GeckoTerminal OHLCV）
 * 支持本地 JSON 缓存，避免重复请求，自带超时与错误降级。
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cacheDir = path.resolve(__dirname, '../../data/ohlcv_cache');
if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });

async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'meme-twoleg-v2/2.0',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 按 CA 查询 DexScreener 实时池子与代币元数据
 */
export async function fetchTokenByCA(ca) {
  const data = await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(ca)}`);
  const pairs = (data.pairs || []).filter(p => p.chainId === 'solana');
  if (pairs.length === 0) return null;
  // 按流动性排序取主池
  pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
  const best = pairs[0];
  return {
    ca,
    symbol: best.baseToken?.symbol || 'UNKNOWN',
    name: best.baseToken?.name || '',
    pairAddress: best.pairAddress,
    dexId: best.dexId,
    priceUsd: parseFloat(best.priceUsd || '0'),
    mcapUsd: best.marketCap || best.fdv || 0,
    liquidityUsd: best.liquidity?.usd || 0,
    volume24hUsd: best.volume?.h24 || 0,
    volume1hUsd: best.volume?.h1 || 0,
    volume6hUsd: best.volume?.h6 || 0,
    priceChange1h: best.priceChange?.h1 ?? null,
    priceChange6h: best.priceChange?.h6 ?? null,
    priceChange24h: best.priceChange?.h24 ?? null,
    pairCreatedAt: best.pairCreatedAt || null,
    ageHours: best.pairCreatedAt ? (Date.now() - best.pairCreatedAt) / 3600_000 : null,
  };
}

/**
 * 获取 Solana 热门/活跃候选代币列表（DexScreener Token Boosts + Profiles，零 Token 免费接口）
 */
export async function fetchHotSolanaTokens(limit = 30) {
  const [boosts, profiles] = await Promise.allSettled([
    fetchJson('https://api.dexscreener.com/token-boosts/top/v1'),
    fetchJson('https://api.dexscreener.com/token-profiles/latest/v1'),
  ]);
  const cas = new Set();
  for (const r of [boosts, profiles]) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      for (const item of r.value) {
        if (item.chainId === 'solana' && item.tokenAddress) {
          cas.add(item.tokenAddress);
        }
      }
    }
  }
  return [...cas].slice(0, limit);
}

/**
 * 拉取 GeckoTerminal 15m OHLCV K 线（支持本地缓存）
 * 返回格式按时间升序: [{ ts, open, high, low, close, volume }, ...]
 */
export async function fetchPoolOHLCV15m(pairAddress, { limit = 300, useCache = true, maxCacheAgeMs = 15 * 60_000 } = {}) {
  const cacheFile = path.join(cacheDir, `${pairAddress}_15m.json`);
  if (useCache && fs.existsSync(cacheFile)) {
    const stat = fs.statSync(cacheFile);
    if (Date.now() - stat.mtimeMs < maxCacheAgeMs) {
      return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    }
  }

  const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(pairAddress)}/ohlcv/minute?aggregate=15&limit=${limit}`;
  const data = await fetchJson(url);
  const rawList = data?.data?.attributes?.ohlcv_list || [];
  // GeckoTerminal 返回倒序 [ts_sec, o, h, l, c, v]
  const candles = rawList
    .map(row => ({
      ts: row[0] * 1000,
      open: Number(row[1]),
      high: Number(row[2]),
      low: Number(row[3]),
      close: Number(row[4]),
      volume: Number(row[5]),
    }))
    .sort((a, b) => a.ts - b.ts);

  if (candles.length > 0) {
    fs.writeFileSync(cacheFile, JSON.stringify(candles), 'utf8');
  }
  return candles;
}
