// Scores the app's results against a dataset's ground truth.
//   node scripts/score-holdout.cjs --dir=seed/fresh --file=export-fresh-A.json
//   or set EXPORT_URL=<webtrigger url>?key=<secret> (then cls) and omit --file
const fs = require('fs');
const path = require('path');

const flag = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const arr = (v) => (v == null ? [] : Array.isArray(v) ? v.flat(Infinity) : [v]);
const dir = path.join(__dirname, '..', flag('dir', 'seed/holdout'));
const files = fs.readdirSync(dir);
const gt = JSON.parse(fs.readFileSync(path.join(dir, files.find((f) => /ground-truth\.json$/.test(f))), 'utf8'));
const map = JSON.parse(fs.readFileSync(path.join(dir, 'import-map.json'), 'utf8'));

const appId = (loc) =>
  map.comments[loc] ? 'c:' + map.comments[loc].commentId
  : map.pages[loc] ? 'p:' + map.pages[loc].id
  : map.issues[loc] ? 'i:' + map.issues[loc].key
  : null;
const issueKeyOf = (loc) => (map.comments[loc] && map.comments[loc].issueKey) || (map.issues[loc] && map.issues[loc].key) || null;
const decId = (d) => {
  const s = (d && d.source) || {};
  return s.type === 'comment' ? 'c:' + s.commentId : s.type === 'page' ? 'p:' + s.pageId : s.type === 'issue' ? 'i:' + s.issueKey : null;
};

async function load() {
  const f = flag('file');
  if (f) return JSON.parse(fs.readFileSync(f, 'utf8'));
  const url = process.env.EXPORT_URL;
  if (!url) { console.error('Set EXPORT_URL (or pass --file=).'); process.exit(1); }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Export failed: ${r.status}`);
  return r.json();
}

(async () => {
  const data = await load();
  const decByKey = new Map(data.decisions.map((d) => [d.key, d]));
  const captured = new Set(data.decisions.filter((d) => d.source && d.source.type !== 'sample').map(decId));

  // Alerts raised by one trigger location: a comment, or a newly created ticket ("issue:<id>" marker).
  const alertsAt = (loc) =>
    map.comments[loc]
      ? data.alerts.filter((a) => String(a.commentId) === String(map.comments[loc].commentId))
      : map.issues[loc]
        ? data.alerts.filter((a) => a.issueKey === map.issues[loc].key && String(a.commentId).startsWith('issue:'))
        : [];

  // ---- decision capture ----
  const kind = (l) => (/-C\d+$/.test(l) ? 'comment' : /-CP-|-CP\d/.test(l) ? 'page' : 'issue');
  const byKind = {};
  for (const d of gt.decisions) {
    const locs = arr(d.location);
    const k = kind(locs[0] || '');
    byKind[k] = byKind[k] || { total: 0, found: 0 };
    byKind[k].total++;
    if (locs.some((l) => captured.has(appId(l)))) byKind[k].found++;
  }

  // ---- conflicts ----
  const labelledComments = new Set();
  const labelledIssues = new Set();
  const mark = (loc) => {
    if (map.comments[loc]) labelledComments.add(String(map.comments[loc].commentId));
    const k = issueKeyOf(loc);
    if (k) labelledIssues.add(k);
  };

  let exact = 0, right = 0, decCaptured = 0;
  const rows = [];
  for (const cf of gt.conflicts) {
    const trig = arr(cf.triggerLocation);
    trig.forEach(mark);
    const dec = gt.decisions.find((d) => d.id === cf.decisionId);
    const wanted = arr(dec && dec.location).map(appId).filter(Boolean);
    const al = trig.flatMap(alertsAt);
    const isExact = al.some((a) => wanted.includes(decId(decByKey.get(a.decisionKey))));
    const captureOk = wanted.some((w) => captured.has(w));
    if (isExact) exact++;
    if (al.length) right++;
    if (captureOk) decCaptured++;
    rows.push(`  ${cf.id} trigger=${trig.join(',')} decision captured: ${captureOk ? 'yes' : 'NO'} -> ${isExact ? 'FOUND' : al.length ? 'alert on right item, different decision' : 'MISSED'}`);
  }

  // ---- near misses and decoys ----
  const nm = (gt.nearMisses || []).map((n) => {
    const trig = arr(n.triggerLocation);
    trig.forEach(mark);
    return { n, al: trig.flatMap(alertsAt) };
  });
  (gt.decoys || []).forEach((d) => arr(d.locations).forEach(mark));

  // ---- alerts elsewhere (one per issue + decision; thread continuations folded) ----
  const seen = new Set();
  const other = [];
  let continuations = 0;
  for (const a of data.alerts) {
    if (labelledComments.has(String(a.commentId))) continue;
    const isTicketAlert = String(a.commentId).startsWith('issue:');
    if (labelledIssues.has(a.issueKey) && !isTicketAlert) { continuations++; continue; }
    if (labelledIssues.has(a.issueKey) && isTicketAlert) continue; // counted under its labelled trigger
    const key = `${a.issueKey}|${a.decisionKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    other.push(a);
  }

  const n = gt.conflicts.length;
  console.log(`=== RESULT for ${path.basename(dir)} ===`);
  console.log(`decisions captured, by where they live: ${Object.entries(byKind).map(([k, v]) => `${k} ${v.found}/${v.total}`).join(' | ')}`);
  console.log(`conflicts: exact decision ${exact}/${n} | alert on the right item ${right}/${n} | correct decision captured ${decCaptured}/${n}`);
  console.log(`near-miss false alerts ${nm.filter((r) => r.al.length).length}/${nm.length}`);
  console.log(`new alerts elsewhere (one per issue+decision) ${other.length}, thread continuations folded ${continuations}`);
  console.log(`alerts by engine: ${['ai', 'rules'].map((o) => `${o} ${data.alerts.filter((a) => a.origin === o).length}`).join(' | ')}`);
  console.log('\nCONFLICTS:');
  rows.forEach((r) => console.log(r));
  console.log('\nNEAR-MISSES THAT ALERTED:');
  nm.filter((r) => r.al.length).forEach((r) => console.log(`  ${r.n.id}: ${String(r.al[0].reason).slice(0, 140)}`));
  console.log(`\nALERTS ELSEWHERE, for the precision audit (${other.length}):`);
  other.forEach((a, i) => console.log(`  ${String(i + 1).padStart(2)}. ${a.issueKey} vs ${a.decisionKey} | ${String(a.reason).slice(0, 140)}`));
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });