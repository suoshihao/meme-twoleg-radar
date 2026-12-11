/**
 * 生成本地实时雷达看板 HTML (reports/radar-dashboard.html)
 * 每次前端扫描完成自动刷新，零依赖、纯静态、浏览器直接打开即看。
 */
import fs from 'fs';
import path from 'path';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function stateBadge(state) {
  const map = {
    WINDOW_READY: ['#10b981', '🎯 入场窗口'],
    RALLY_OBSERVE: ['#f59e0b', '📈 拉升观察'],
    PULLBACK_WAIT: ['#38bdf8', '⏳ 回调蹲守'],
    FORMING: ['#a78bfa', '🧩 形态酝酿'],
    LEG1_WATCHING: ['#64748b', '👁️ 一段入池'],
  };
  const [color, text] = map[state] || ['#64748b', state || '-'];
  return `<span class="badge" style="background:${color}22;color:${color};border:1px solid ${color}55">${esc(text)}</span>`;
}

function vpBadge(vp) {
  if (!vp || !vp.valid) return '<span class="muted">待K线</span>';
  const color = vp.grade === 'strong' ? '#10b981' : (vp.passSupport ? '#38bdf8' : '#94a3b8');
  return `<span class="badge" style="background:${color}22;color:${color}">${esc(vp.grade)}</span> <span class="mono">C:${vp.vpC}% D:${vp.vpD}%</span>`;
}

export function renderRadarDashboard({ watchlist, paperState, alerts = [], outPath }) {
  const items = Object.values(watchlist.items || {}).sort((a, b) => {
    const order = { WINDOW_READY: 5, PULLBACK_WAIT: 4, FORMING: 3, RALLY_OBSERVE: 2, LEG1_WATCHING: 1 };
    const diff = (order[b.state] || 0) - (order[a.state] || 0);
    if (diff !== 0) return diff;
    return (b.chipScore || 0) - (a.chipScore || 0);
  });

  const strongVpCount = items.filter(x => x.volumeProfile?.passStrong).length;
  const readyCount = items.filter(x => x.state === 'WINDOW_READY').length;
  const st = paperState?.stats || { settled: 0, wins: 0, partials: 0, losses: 0, totalR: 0 };
  const wr = st.settled > 0 ? (((st.wins + (st.partials || 0)) / st.settled) * 100).toFixed(1) : '0.0';

  const rowsHtml = items.map(it => {
    const mcapK = it.lastMcapUsd ? `$${Math.round(it.lastMcapUsd / 1000).toLocaleString()}K` : '-';
    const gmgnUrl = `https://gmgn.ai/sol/token/${it.ca}`;
    const dexUrl = `https://dexscreener.com/solana/${it.pairAddress || it.ca}`;
    const vp = it.volumeProfile;
    const vwapTxt = vp?.valid ? `${vp.vwapDiffPct >= 0 ? '+' : ''}${vp.vwapDiffPct}%` : '-';
    const boostTag = it.isBoosted ? ' <span class="tag-warn">Boost</span>' : '';
    return `<tr>
      <td><strong>${esc(it.symbol)}</strong>${boostTag}<br><span class="mono muted">${esc(it.ca.slice(0, 6))}...${esc(it.ca.slice(-4))}</span></td>
      <td>${stateBadge(it.state)}<br><span class="muted small">${esc(it.lastPatternNote || '')}</span></td>
      <td class="mono">${mcapK}<br><span class="muted small">换手 ${it.turnoverRatio24h ?? '-'}x</span></td>
      <td class="mono">${it.totalHolders ?? '-'}<br><span class="muted small">Top10: ${it.top10NonLpPct ?? '-'}%</span></td>
      <td>${vpBadge(vp)}<br><span class="muted small">偏离VWAP: ${vwapTxt}</span></td>
      <td class="mono">${it.drawdownFromPeakPct != null ? '-' + it.drawdownFromPeakPct + '%' : '-'}</td>
      <td><span class="score">${it.chipScore ?? '-'}</span></td>
      <td class="small muted">${esc((it.sources || []).join(', '))}</td>
      <td><a href="${gmgnUrl}" target="_blank">GMGN</a> · <a href="${dexUrl}" target="_blank">Dex</a></td>
    </tr>`;
  }).join('\n');

  const openHtml = (paperState?.openSignals || []).map(s => `<tr>
    <td class="mono">#${s.id}</td>
    <td><strong>${esc(s.symbol)}</strong></td>
    <td class="mono">$${Math.round((s.entryMcap || 0) / 1000)}K</td>
    <td class="mono">${s.entryPrice}</td>
    <td class="mono">${s.stopPrice} (${(s.sdPct * 100).toFixed(1)}%)</td>
    <td class="mono">${s.targetPrice}</td>
    <td class="small muted">${esc((s.signalTime || '').slice(0, 19).replace('T', ' '))}</td>
  </tr>`).join('\n') || '<tr><td colspan="7" class="muted" style="text-align:center">暂无开放纸面单</td></tr>';

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Meme 二段前端雷达看板 v3</title>
<style>
  :root { --bg:#0b1120; --card:#111827; --border:#1f2937; --text:#e5e7eb; --muted:#94a3b8; }
  * { box-sizing:border-box; }
  body { margin:0; padding:24px; background:var(--bg); color:var(--text); font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
  h1 { margin:0 0 6px; font-size:22px; }
  .sub { color:var(--muted); font-size:13px; margin-bottom:20px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; margin-bottom:22px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px 16px; }
  .card .k { color:var(--muted); font-size:12px; }
  .card .v { font-size:24px; font-weight:700; margin-top:4px; }
  .section { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:16px; margin-bottom:20px; overflow-x:auto; }
  .section h2 { margin:0 0 12px; font-size:16px; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--border); vertical-align:middle; }
  th { color:var(--muted); font-weight:600; font-size:12px; }
  .mono { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; }
  .muted { color:var(--muted); }
  .small { font-size:11px; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:600; }
  .tag-warn { background:#f59e0b22; color:#f59e0b; font-size:10px; padding:1px 5px; border-radius:4px; }
  .score { font-weight:700; color:#38bdf8; }
  a { color:#60a5fa; text-decoration:none; }
  a:hover { text-decoration:underline; }
</style>
</head>
<body>
  <h1>🎯 Meme 二段前端状态机雷达看板 (v3 · 零 Token)</h1>
  <div class="sub">最后刷新：${esc(watchlist.updatedAt || new Date().toISOString())} · 观察池保留 72h（脱离热搜持续伏击缩量横盘）</div>

  <div class="grid">
    <div class="card"><div class="k">观察池存活标的</div><div class="v">${items.length}</div></div>
    <div class="card"><div class="k">筹码强拖底 (VP双过14%)</div><div class="v" style="color:#10b981">${strongVpCount}</div></div>
    <div class="card"><div class="k">当前入场窗口</div><div class="v" style="color:#38bdf8">${readyCount}</div></div>
    <div class="card"><div class="k">纸面开放持仓</div><div class="v">${(paperState?.openSignals || []).length}</div></div>
    <div class="card"><div class="k">纸面已结算 / 胜率</div><div class="v">${st.settled} / ${wr}%</div></div>
    <div class="card"><div class="k">纸面累计净值</div><div class="v" style="color:${st.totalR >= 0 ? '#10b981' : '#ef4444'}">${st.totalR >= 0 ? '+' : ''}${st.totalR}R</div></div>
  </div>

  <div class="section">
    <h2>📡 持久化观察池（Stage A 链上筛 + Stage B 脱离热搜 15m K 线伏击）</h2>
    <table>
      <thead>
        <tr><th>代币</th><th>状态</th><th>市值 / 换手</th><th>持币人 / 非池Top10</th><th>成交筹码分布 (VP C/D)</th><th>距高点回撤</th><th>筹码分</th><th>来源</th><th>快捷查看</th></tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>

  <div class="section">
    <h2>📒 当前开放纸面单（自动按 15m K 线结算）</h2>
    <table>
      <thead><tr><th>ID</th><th>代币</th><th>入场市值</th><th>入场价</th><th>止损价 (sd)</th><th>目标价</th><th>入场时间</th></tr></thead>
      <tbody>${openHtml}</tbody>
    </table>
  </div>
</body>
</html>`;

  fs.writeFileSync(outPath, html, 'utf8');
}
