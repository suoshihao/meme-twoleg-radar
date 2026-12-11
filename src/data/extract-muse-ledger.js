/**
 * 从 Muse 历史对话切片 (docs/muse-conversation-excerpts.md) 中解析历史二段信号与结算台账
 * 输出:
 *   - data/muse_ledger.json
 *   - data/muse_ledger.csv
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../..');
const excerptsPath = path.join(projectRoot, 'docs', 'muse-conversation-excerpts.md');
const dataDir = path.join(projectRoot, 'data');

if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

function parseMoney(str) {
  if (!str) return null;
  const clean = str.replace(/[$,\s]/g, '');
  const m = clean.match(/^([\d.]+)([KMBkmb])?$/);
  if (!m) return null;
  let val = parseFloat(m[1]);
  const unit = (m[2] || '').toUpperCase();
  if (unit === 'K') val *= 1e3;
  else if (unit === 'M') val *= 1e6;
  else if (unit === 'B') val *= 1e9;
  return Math.round(val);
}

function parseStage(text) {
  if (/回调横盘|横盘/.test(text)) return 'consolidation';
  if (/拉升中|拉升段|拉升腿/.test(text)) return 'rally';
  return 'unknown';
}

function parseChipGrade(text) {
  if (/拖底强|强档|强拖底|双过线/.test(text)) return 'strong';
  if (/单边\s*D|拖底成立.*D/.test(text)) return 'single_d';
  if (/单边\s*C|拖底成立.*C/.test(text)) return 'single_c';
  if (/拖底成立/.test(text)) return 'ok';
  if (/拖底不足|双不过/.test(text)) return 'weak';
  return 'unknown';
}

function parseHotSrc(text) {
  const m = text.match(/hot_src\s*[=：:]\s*(1h|6h|24h|both)/i);
  if (m) return m[1].toLowerCase();
  if (/both\s*来源|1h\+6h/.test(text)) return 'both';
  if (/6h\s*来源|（强，6h）|6h\s*热搜/.test(text)) return '6h';
  if (/1h\s*来源|1h\s*热搜/.test(text)) return '1h';
  return 'unknown';
}

export function extractMuseLedger() {
  const raw = fs.readFileSync(excerptsPath, 'utf8');
  const blocks = raw.split(/\n---\n/);

  const signals = new Map(); // id -> record

  // Pass 1: Extract signal creation & metadata
  for (const block of blocks) {
    const timeMatch = block.match(/\*\*\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] (Muse AI|You):\*\*/);
    if (!timeMatch || timeMatch[2] !== 'Muse AI') continue;
    const timestamp = timeMatch[1];

    // Match signal declarations like:
    // **ETCHY #470 · 回调横盘 · 入场窗口**
    // **新信号 · mihao #472 拉升中**
    // OPCAT 当前市值约 $1,305K，新拉升中信号 #473
    const idMatches = [...block.matchAll(/([A-Za-z0-9_$-]{2,20})\s*#(\d{1,3})\b/g)];
    const caMatch = block.match(/`?([1-9A-HJ-NP-Za-km-z]{32,44})`?/);

    for (const im of idMatches) {
      const symbol = im[1].replace(/^\$/, '');
      const id = parseInt(im[2], 10);
      if (id < 1 || id > 500) continue;
      // Ignore common false positive prefixes
      if (/^(msg|phase|item|part|turn|step|round|第)$/i.test(symbol)) continue;

      const isNewSignal = /新信号|新报|入场市值|止损市值|目标市值/.test(block);
      if (!signals.has(id) && isNewSignal) {
        const entryM = block.match(/入场市值[^\d$]*\$?([\d.,]+[KMBkmb]?)/);
        const stopM = block.match(/止损市值[^\d$]*\$?([\d.,]+[KMBkmb]?)/);
        const targetM = block.match(/目标市值[^\d$]*\$?([\d.,]+[KMBkmb]?)/);
        const sdM = block.match(/(?:sd_pct|止损距离|sd)[^\d]*([\d.]+)%/i);
        const cM = block.match(/\bC\s*[:：=]?\s*([\d.]+)%/);
        const dM = block.match(/\bD\s*[:：=]?\s*([\d.]+)%/);
        const bundlerM = block.match(/bundler[^%]*?([\d.]+)%/i);

        const entryMcap = entryM ? parseMoney(entryM[1]) : null;
        const stopMcap = stopM ? parseMoney(stopM[1]) : null;
        const targetMcap = targetM ? parseMoney(targetM[1]) : null;
        let sdPct = sdM ? parseFloat(sdM[1]) / 100 : null;
        if (sdPct === null && entryMcap && stopMcap && entryMcap > 0) {
          sdPct = Number(((entryMcap - stopMcap) / entryMcap).toFixed(4));
        }

        signals.set(id, {
          id,
          symbol,
          ca: caMatch ? caMatch[1] : null,
          signalTime: timestamp,
          date: timestamp.slice(0, 10),
          stage: parseStage(block),
          chipGrade: parseChipGrade(block),
          hotSrc: parseHotSrc(block),
          entryMcap,
          stopMcap,
          targetMcap,
          sdPct,
          chipC: cM ? parseFloat(cM[1]) : null,
          chipD: dM ? parseFloat(dM[1]) : null,
          bundlerPct: bundlerM ? parseFloat(bundlerM[1]) : null,
          outcome: 'OPEN',
          pnlR: null,
          settleTime: null,
        });
      } else if (signals.has(id)) {
        // Enrich missing CA or fields
        const rec = signals.get(id);
        if (!rec.ca && caMatch) rec.ca = caMatch[1];
        if (rec.hotSrc === 'unknown') {
          const hs = parseHotSrc(block);
          if (hs !== 'unknown') rec.hotSrc = hs;
        }
      }
    }

    // Pass 2: Extract settlements like "#457 已于 12-09 00:15 触目标结算 WIN +3R" or "#466 已于 19:00 触止损结算 LOSS −1R"
    const settleRegex = /#(\d{1,3})[^。\n]{0,60}?(WIN\s*\+?([\d.]+)R|LOSS\s*[-−]?([\d.]+)R|EXPIRED|触目标|触止损|止盈结算|止损结算|过期结算)/gi;
    for (const sm of block.matchAll(settleRegex)) {
      const id = parseInt(sm[1], 10);
      const rec = signals.get(id);
      if (!rec) continue;
      const tag = sm[2];
      if (/WIN|触目标|止盈/i.test(tag)) {
        rec.outcome = 'WIN';
        rec.pnlR = sm[3] ? parseFloat(sm[3]) : 3.0;
        rec.settleTime = timestamp;
      } else if (/LOSS|触止损|止损/i.test(tag)) {
        rec.outcome = 'LOSS';
        rec.pnlR = sm[4] ? -parseFloat(sm[4]) : -1.0;
        rec.settleTime = timestamp;
      } else if (/EXPIRED|过期/i.test(tag)) {
        rec.outcome = 'EXPIRED';
        rec.pnlR = 0;
        rec.settleTime = timestamp;
      }
    }
  }

  const list = [...signals.values()].sort((a, b) => a.id - b.id);
  fs.writeFileSync(path.join(dataDir, 'muse_ledger.json'), JSON.stringify(list, null, 2), 'utf8');

  // Also write CSV
  const headers = [
    'id', 'symbol', 'ca', 'signalTime', 'date', 'stage', 'chipGrade', 'hotSrc',
    'entryMcap', 'stopMcap', 'targetMcap', 'sdPct', 'chipC', 'chipD', 'bundlerPct',
    'outcome', 'pnlR', 'settleTime',
  ];
  const csvLines = [headers.join(',')];
  for (const r of list) {
    csvLines.push(headers.map(h => {
      const v = r[h];
      return v === null || v === undefined ? '' : String(v).replace(/,/g, '');
    }).join(','));
  }
  fs.writeFileSync(path.join(dataDir, 'muse_ledger.csv'), csvLines.join('\n'), 'utf8');

  return list;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const list = extractMuseLedger();
  const settled = list.filter(x => x.outcome !== 'OPEN');
  const withCa = list.filter(x => x.ca);
  const withEntry = list.filter(x => x.entryMcap);
  console.log(`Extracted ${list.length} signals from Muse conversation excerpts.`);
  console.log(`  With CA: ${withCa.length}, With entryMcap: ${withEntry.length}, With outcome: ${settled.length}`);
  console.log(`  Saved -> data/muse_ledger.json & data/muse_ledger.csv`);
}
