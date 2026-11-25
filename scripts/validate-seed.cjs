const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'seed');
const problems = [];
const warn = (m) => problems.push(m);

function load(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  } catch (e) {
    warn(`${name}: cannot read or parse (${e.message})`);
    return null;
  }
}

const asList = (d, keys) => {
  if (Array.isArray(d)) return d;
  if (d && typeof d === 'object') {
    for (const k of keys) if (Array.isArray(d[k])) return d[k];
  }
  return [];
};

const ids = new Set();
function register(id, where) {
  if (!id) return warn(`${where}: missing id`);
  if (ids.has(id)) warn(`${where}: duplicate id ${id}`);
  ids.add(id);
}

const files = {
  PAY: 'pay-issues.json',
  AUTH: 'auth-issues.json',
  MOB: 'mob-issues.json',
  DATA: 'data-issues.json',
};

const counts = {};
let totalComments = 0;

for (const [proj, file] of Object.entries(files)) {
  const issues = asList(load(file), ['issues']);
  counts[proj] = issues.length;
  for (const i of issues) {
    register(i.seedId, `${file} issue`);
    if (i.project && i.project !== proj) warn(`${i.seedId}: project is ${i.project}, file is ${proj}`);
    if (!i.summary) warn(`${i.seedId}: empty summary`);
    if (typeof i.createdOrder !== 'number') warn(`${i.seedId}: createdOrder missing`);
    if (Array.isArray(i.links) && i.links.length) warn(`${i.seedId}: has links (should be empty)`);
    for (const c of i.comments || []) {
      totalComments++;
      register(c.seedCommentId, `${i.seedId} comment`);
      if (!c.body) warn(`${c.seedCommentId}: empty body`);
    }
  }
}

const pages = asList(load('confluence-pages.json'), ['pages']);
for (const p of pages) {
  register(p.seedId, 'confluence page');
  if (!p.title || !p.body) warn(`${p.seedId}: missing title or body`);
  if (typeof p.createdOrder !== 'number') warn(`${p.seedId}: createdOrder missing`);
}

const people = asList(load('people.json'), ['people']);

const gt = load('ground-truth.json') || {};
const decisionIds = new Set((gt.decisions || []).map((d) => d.id));

const ref = (v, where) => {
  if (v == null) return;
  const list = Array.isArray(v) ? v.flat(Infinity) : [v];
  list.forEach((x) => {
    const id = typeof x === 'object' && x !== null ? x.id ?? x.location : x;
    if (!ids.has(id)) warn(`${where}: unknown reference ${id}`);
  });
};

(gt.decisions || []).forEach((d) => {
  ref(d.location, `decision ${d.id}`);
  if (d.status === 'superseded' && !decisionIds.has(d.supersededBy)) {
    warn(`decision ${d.id}: supersededBy ${d.supersededBy} not found`);
  }
});
[...(gt.conflicts || []), ...(gt.nearMisses || [])].forEach((c) => {
  if (!decisionIds.has(c.decisionId)) warn(`${c.id}: unknown decisionId ${c.decisionId}`);
  ref(c.triggerLocation, c.id);
});
(gt.hiddenDependencies || []).forEach((h) => {
  ref(h.from, `dependency ${h.id}`);
  ref(h.to, `dependency ${h.id}`);
});
(gt.decoys || []).forEach((d) => ref(d.locations, `decoy ${d.id}`));
ref(gt.noiseLookalikes, 'noiseLookalikes');

console.log('--- SEED REPORT ---');
console.log('Issues per project:', counts);
console.log('Total issues:', Object.values(counts).reduce((a, b) => a + b, 0));
console.log('Comments:', totalComments, '| Pages:', pages.length, '| People:', people.length);
console.log(
  'Ground truth -> decisions:', (gt.decisions || []).length,
  '| conflicts:', (gt.conflicts || []).length,
  '| near-misses:', (gt.nearMisses || []).length,
  '| hidden deps:', (gt.hiddenDependencies || []).length,
  '| decoys:', (gt.decoys || []).length,
  '| noise:', (gt.noiseLookalikes || []).length
);
if (problems.length === 0) {
  console.log('✔ No problems found.');
} else {
  console.log(`✖ ${problems.length} problem(s):`);
  problems.forEach((p) => console.log(' -', p));
  process.exitCode = 1;
}