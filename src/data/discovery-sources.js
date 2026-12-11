/**
 * 多源非拥挤前端发现漏斗 v3.1（Multi-Source Discovery + 限频预算控制）
 *
 * 组合两类独立数据源，既扩大覆盖面，又不挤爆 GeckoTerminal 30 req/min 的 K 线配额：
 *   A. GeckoTerminal 3 核心榜（仅用 3 次请求，把 90% 配额留给 Stage B 拉 K 线！）
 *      - trending_pools (p1)
 *      - pools?sort=h24_tx_count_desc (p1)  ← 最能发现非热搜但散户真实高频换手的币
 *      - new_pools (p1)                     ← 捕捉刚毕业第一段的早期标的
 *   B. DexScreener 免费多维搜索（独立配额，不占 Gecko 额度！）
 *      - /latest/dex/search?q=pump          ← 覆盖 PumpSwap / Raydium 活跃 Meme
 *      - /token-boosts/top/v1               ← 仅用于打「isBoosted」标签（区分付费推广 vs 自然盘）
 * 然后通过 DexScreener 批量接口（每批 28 个 CA）统一补全精确市值、币龄、多周期涨跌幅与买卖笔数。
 */

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchJson(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'meme-twoleg-v3/3.1' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

const GECKO_FEEDS = [
  { name: 'gecko_trending', url: 'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=1' },
  { name: 'gecko_txns', url: 'https://api.geckoterminal.com/api/v2/networks/solana/pools?page=1&sort=h24_tx_count_desc' },
  { name: 'gecko_new', url: 'https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1' },
];

const DEX_SEARCH_QUERIES = ['pump', 'SOL', 'AI', 'cat', 'dog'];
const EXCLUDE_BASE_REGEX = /^(SOL|WSOL|USDC|USDT|WBTC|WETH|JLP|cbBTC|mSOL|jitoSOL|bSOL|USDS|PYUSD|INF|TRUMP|MELANIA)\s*\//i;

export async function discoverMultiSourceCandidates() {
  const byCa = new Map(); // ca -> { ca, pairAddress, symbol, sources: Set, isBoosted: boolean }

  // 1. 拉取 DexScreener Boosts 仅作「付费推广标记」
  const boostedCas = new Set();
  try {
    const boosts = await fetchJson('https://api.dexscreener.com/token-boosts/top/v1');
    if (Array.isArray(boosts)) {
      for (const b of boosts) {
        if (b.chainId === 'solana' && b.tokenAddress) boostedCas.add(b.tokenAddress);
      }
    }
  } catch {}

  // 2. GeckoTerminal 3 核心源（节流留足配额给 Stage B）
  for (const feed of GECKO_FEEDS) {
    try {
      const data = await fetchJson(feed.url);
      for (const item of data.data || []) {
        const attr = item.attributes || {};
        const name = attr.name || '';
        if (EXCLUDE_BASE_REGEX.test(name)) continue;

        const baseTokenId = item.relationships?.base_token?.data?.id || '';
        const ca = baseTokenId.replace(/^solana_/, '');
        if (!ca || ca.length < 30) continue;

        const fdv = parseFloat(attr.fdv_usd || attr.market_cap_usd || '0');
        const liq = parseFloat(attr.reserve_in_usd || '0');
        if (fdv < 100_000 || fdv > 10_000_000) continue;
        if (liq < 10_000) continue;

        if (!byCa.has(ca)) {
          byCa.set(ca, {
            ca,
            pairAddress: attr.address,
            symbol: name.split('/')[0].trim(),
            sources: new Set([feed.name]),
            isBoosted: boostedCas.has(ca),
          });
        } else {
          byCa.get(ca).sources.add(feed.name);
        }
      }
      await sleep(1100);
    } catch (e) {
      console.log(`  [Discovery] ${feed.name} skipped: ${e.message}`);
    }
  }

  // 3. DexScreener 免费多关键词搜索源（独立配额，补充 PumpSwap / Raydium 活跃盘）
  for (const q of DEX_SEARCH_QUERIES) {
    try {
      const data = await fetchJson(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`);
      for (const p of data.pairs || []) {
        if (p.chainId !== 'solana') continue;
        const ca = p.baseToken?.address;
        const sym = p.baseToken?.symbol || '';
        if (!ca || EXCLUDE_BASE_REGEX.test(`${sym}/SOL`)) continue;
        const mcap = p.marketCap || p.fdv || 0;
        const liq = p.liquidity?.usd || 0;
        const vol24 = p.volume?.h24 || 0;
        if (mcap < 150_000 || mcap > 8_000_000) continue;
        if (liq < 15_000 || vol24 < 100_000) continue;

        if (!byCa.has(ca)) {
          byCa.set(ca, {
            ca,
            pairAddress: p.pairAddress,
            symbol: sym,
            sources: new Set([`dex_${q}`]),
            isBoosted: boostedCas.has(ca),
          });
        } else {
          byCa.get(ca).sources.add(`dex_${q}`);
        }
      }
      await sleep(300);
    } catch {}
  }

  return [...byCa.values()].map(x => ({ ...x, sources: [...x.sources] }));
}

export async function enrichWithDexScreenerBatch(candidates) {
  const enriched = new Map();
  const batchSize = 28;

  for (let i = 0; i < candidates.length; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
    const caList = batch.map(c => c.ca).join(',');
    try {
      const data = await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${caList}`);
      const pairsByCa = new Map();
      for (const p of data.pairs || []) {
        if (p.chainId !== 'solana') continue;
        const ca = p.baseToken?.address;
        if (!ca) continue;
        if (!pairsByCa.has(ca)) pairsByCa.set(ca, []);
        pairsByCa.get(ca).push(p);
      }

      for (const cand of batch) {
        const pairs = pairsByCa.get(cand.ca) || [];
        if (pairs.length === 0) continue;
        pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
        const best = pairs[0];
        const mcapUsd = best.marketCap || best.fdv || 0;
        const liquidityUsd = best.liquidity?.usd || 0;
        const volume24hUsd = best.volume?.h24 || 0;
        const ageHours = best.pairCreatedAt ? (Date.now() - best.pairCreatedAt) / 3600_000 : null;

        enriched.set(cand.ca, {
          ca: cand.ca,
          symbol: best.baseToken?.symbol || cand.symbol,
          name: best.baseToken?.name || '',
          pairAddress: best.pairAddress || cand.pairAddress,
          dexId: best.dexId,
          sources: cand.sources,
          isBoosted: Boolean(cand.isBoosted),
          priceUsd: parseFloat(best.priceUsd || '0'),
          mcapUsd: Math.round(mcapUsd),
          liquidityUsd: Math.round(liquidityUsd),
          volume24hUsd: Math.round(volume24hUsd),
          volume6hUsd: Math.round(best.volume?.h6 || 0),
          volume1hUsd: Math.round(best.volume?.h1 || 0),
          turnoverRatio24h: liquidityUsd > 0 ? Number((volume24hUsd / liquidityUsd).toFixed(2)) : 0,
          priceChange5m: best.priceChange?.m5 ?? null,
          priceChange1h: best.priceChange?.h1 ?? null,
          priceChange6h: best.priceChange?.h6 ?? null,
          priceChange24h: best.priceChange?.h24 ?? null,
          txns1h: best.txns?.h1 || null,
          txns6h: best.txns?.h6 || null,
          txns24h: best.txns?.h24 || null,
          ageHours: ageHours != null ? Number(ageHours.toFixed(1)) : null,
        });
      }
      await sleep(350);
    } catch (e) {
      console.log(`  [DexScreener batch] failed: ${e.message}`);
    }
  }

  return [...enriched.values()];
}
