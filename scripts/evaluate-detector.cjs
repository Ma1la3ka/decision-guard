const fs = require('fs');
const path = require('path');
const { analyseText, DEFAULT_THRESHOLD, BORDER } = require('../src/engine/detector');
const { flattenAdf } = require('../src/engine/adf');

const dir = path.join(__dirname, '..', 'seed');
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const listOf = (d, k) => (Array.isArray(d) ? d : d[k] || []);
const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const short = (s, n = 130) => String(s).replace(/\s+/g, ' ').slice(0, n);

const THRESHOLD = Number(process.argv[2]) || DEFAULT_THRESHOLD;

const sample = {
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'We decided to use Postgres instead of MongoDB because of cost.' }] }],
};
console.log('ADF flatten check:', flattenAdf(sample));

const units = [];
for (const f of ['pay', 'auth', 'mob', 'data']) {
  for (const i of listOf(readJson(`${f}-issues.json`), 'issues')) {
    units.push({ id: i.seedId, text: `${i.summary}\n${i.description || ''}` });
    for (const c of i.comments || []) units.push({ id: c.seedCommentId, text: c.body });
  }
}
for (const p of listOf(readJson('confluence-pages.json'), 'pages')) {
  units.push({ id: p.seedId, text: p.body });
}

const gt = readJson('ground-truth.json');
const positives = new Set(gt.decisions.flatMap((d) => arr(d.location)));
const noise = new Set((gt.noiseLookalikes || []).flat(Infinity));

for (const u of units) {
  Object.assign(u, analyseText(u.text), { truth: positives.has(u.id), isNoise: noise.has(u.id) });
}

function metrics(t) {
  let tp = 0, fp = 0, fn = 0;
  for (const u of units) {
    const pred = u.score >= t;
    if (pred && u.truth) tp++;
    else if (pred && !u.truth) fp++;
    else if (!pred && u.truth) fn++;
  }
  const p = tp / (tp + fp || 1);
  const r = tp / (tp + fn || 1);
  return { tp, fp, fn, p, r, f1: p + r ? (2 * p * r) / (p + r) : 0 };
}

console.log(`\nUnits scored: ${units.length} | true decision locations: ${positives.size}`);
console.log('\nThreshold sweep:');
for (const t of [2, 2.5, 3, 3.5, 4, 4.5, 5, 6]) {
  const m = metrics(t);
  console.log(
    `  t=${String(t).padEnd(4)} precision=${m.p.toFixed(2)} recall=${m.r.toFixed(2)} f1=${m.f1.toFixed(2)}  (TP ${m.tp}, FP ${m.fp}, FN ${m.fn})`
  );
}

const m = metrics(THRESHOLD);
console.log(`\n=== AT THRESHOLD ${THRESHOLD}: precision ${m.p.toFixed(2)}, recall ${m.r.toFixed(2)}, f1 ${m.f1.toFixed(2)} ===`);

const noiseUnits = units.filter((u) => u.isNoise);
const noiseHits = noiseUnits.filter((u) => u.score >= THRESHOLD);
console.log(`Noise lookalikes wrongly flagged: ${noiseHits.length} of ${noiseUnits.length}`);

const band = units.filter((u) => u.score >= BORDER && u.score < THRESHOLD);
console.log(`Borderline band [${BORDER}, ${THRESHOLD}): ${band.length} units (${band.filter((u) => u.truth).length} real decisions, ${band.filter((u) => !u.truth).length} not)`);

console.log('\nMISSED DECISIONS:');
units
  .filter((u) => u.truth && u.score < THRESHOLD)
  .forEach((u) => console.log(`  ${u.id} score=${u.score.toFixed(1)} | ${short(u.best)}`));

console.log('\nFALSE ALARMS (top 15):');
units
  .filter((u) => !u.truth && u.score >= THRESHOLD)
  .sort((a, b) => b.score - a.score)
  .slice(0, 15)
  .forEach((u) =>
    console.log(`  ${u.id}${u.isNoise ? ' [noise]' : ''} score=${u.score.toFixed(1)} | ${short(u.best)}\n      ${u.reasons.join(', ')}`)
  );