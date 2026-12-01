// Checks a dataset folder without printing any of its content (IDs and counts only).
//   node scripts/validate-fresh.cjs seed/fresh
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', process.argv[2] || 'seed/fresh');
const files = fs.readdirSync(dir);
const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const listOf = (d, k) => (Array.isArray(d) ? d : (d && d[k]) || []);
const arr = (v) => (v == null ? [] : [].concat(v).flat(Infinity));
const problems = [];
const bad = (m) => problems.push(m);

const issues = files.filter((f) => /issues\.json$/.test(f)).flatMap((f) => listOf(read(f), 'issues'));
const pageFile = files.find((f) => /confluence-pages\.json$/.test(f));
const pages = pageFile ? listOf(read(pageFile), 'pages') : [];
const peopleFile = files.find((f) => /people\.json$/.test(f));
const people = peopleFile ? listOf(read(peopleFile), 'people') : [];
const gtFile = files.find((f) => /ground-truth\.json$/.test(f));
if (!gtFile) { console.error('No ground-truth file found.'); process.exit(1); }
const gt = read(gtFile);

const order = new Map(); // location -> creation order (comments sort just after their ticket)
const ids = new Set();
const orders = new Set();
const dup = (id) => { if (ids.has(id)) bad(`duplicate id ${id}`); ids.add(id); };
const checkOrder = (id, v) => {
  if (typeof v !== 'number') return bad(`${id}: createdOrder is not a number`);
  if (orders.has(v)) bad(`${id}: createdOrder ${v} is not unique`);
  orders.add(v);
};
const personIds = new Set(people.flatMap((p) => [p.id, p.name, p.handle].filter(Boolean)));
const perProject = {};
let nComments = 0;

for (const x of issues) {
  dup(x.seedId);
  if (!x.project) bad(`${x.seedId}: no project`);
  perProject[x.project] = (perProject[x.project] || 0) + 1;
  if (!x.summary) bad(`${x.seedId}: no summary`);
  checkOrder(x.seedId, x.createdOrder);
  order.set(x.seedId, x.createdOrder);
  (x.comments || []).forEach((c, i) => {
    nComments++;
    dup(c.seedCommentId);
    if (!/-C\d+$/.test(String(c.seedCommentId))) bad(`${c.seedCommentId}: comment id must end in -C<number>`);
    if (!c.body) bad(`${c.seedCommentId}: empty body`);
    if (personIds.size && !personIds.has(c.author)) bad(`${c.seedCommentId}: unknown author`);
    order.set(c.seedCommentId, x.createdOrder + (i + 1) / 1000);
  });
}
for (const p of pages) {
  dup(p.seedId);
  if (!String(p.seedId).includes('-CP-')) bad(`${p.seedId}: page id must contain -CP-`);
  if (!p.body) bad(`${p.seedId}: empty page body`);
  checkOrder(p.seedId, p.createdOrder);
  order.set(p.seedId, p.createdOrder);
}

const need = (loc, what) => { if (!order.has(loc)) bad(`${what}: location ${loc} does not exist`); };
const decisions = gt.decisions || [];
const decIds = new Set();
for (const d of decisions) {
  if (decIds.has(d.id)) bad(`duplicate decision id ${d.id}`);
  decIds.add(d.id);
  arr(d.location).forEach((l) => need(l, d.id));
}
for (const d of decisions) if (d.supersedes && !decIds.has(d.supersedes)) bad(`${d.id}: supersedes unknown ${d.supersedes}`);
const earliest = (id) => {
  const d = decisions.find((x) => x.id === id);
  const v = d ? arr(d.location).map((l) => order.get(l)).filter((n) => n != null) : [];
  return v.length ? Math.min(...v) : null;
};
const checkTriggers = (list, label) => {
  for (const c of list || []) {
    if (!decIds.has(c.decisionId)) bad(`${c.id}: unknown decision ${c.decisionId}`);
    const t = arr(c.triggerLocation);
    if (!t.length) bad(`${c.id}: no trigger`);
    const d = earliest(c.decisionId);
    for (const l of t) {
      need(l, c.id);
      if (d != null && order.has(l) && !(d < order.get(l))) bad(`${c.id}: decision ${c.decisionId} is not created before its trigger ${l}`);
    }
  }
};
checkTriggers(gt.conflicts, 'conflict');
checkTriggers(gt.nearMisses, 'near-miss');
for (const d of gt.decoys || []) arr(d.locations).forEach((l) => need(l, d.id));
for (const l of gt.noiseLookalikes || []) need(l, 'noiseLookalikes');

const kind = (l) => (/-C\d+$/.test(l) ? 'comment' : /-CP-/.test(l) ? 'page' : 'issue');
const tally = (list) => list.reduce((m, l) => ((m[kind(l)] = (m[kind(l)] || 0) + 1), m), {});

console.log('--- DATASET CHECK (counts only, no content) ---');
console.log('issues per project:', perProject);
console.log(`issues ${issues.length} | comments ${nComments} | pages ${pages.length} | people ${people.length}`);
console.log(`decisions ${decisions.length} (live in: ${JSON.stringify(tally(decisions.map((d) => arr(d.location)[0] || '')))}), superseding ${decisions.filter((d) => d.supersedes).length}`);
console.log(`conflicts ${(gt.conflicts || []).length} (triggered by: ${JSON.stringify(tally((gt.conflicts || []).flatMap((c) => arr(c.triggerLocation))))})`);
console.log(`near-misses ${(gt.nearMisses || []).length} | decoys ${(gt.decoys || []).length} | noise lookalikes ${(gt.noiseLookalikes || []).length}`);
if (problems.length) {
  console.log(`PROBLEMS (${problems.length}):`);
  problems.slice(0, 40).forEach((p) => console.log('  ' + p));
} else {
  console.log('No problems found.');
}
process.exitCode = problems.length ? 1 : 0;