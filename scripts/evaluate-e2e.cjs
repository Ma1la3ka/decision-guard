const fs = require('fs');
const path = require('path');
const { analyseText, DEFAULT_THRESHOLD } = require('../src/engine/detector');
const { Corpus } = require('../src/engine/text');
const { DecisionStore } = require('../src/engine/store');
const { findConflicts, shortlist } = require('../src/engine/retrieval');

const dir = path.join(__dirname, '..', process.argv[2] || 'seed');
const ALERT_T = Number(process.argv[3]) || 5;
const SWEEP = [4, 5, 6, 7];

const files = fs.readdirSync(dir);
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const listOf = (d, k) => (Array.isArray(d) ? d : d[k] || []);
const arr = (v) => (v == null ? [] : Array.isArray(v) ? v.flat(Infinity) : [v]);
const short = (s, n = 110) => String(s).replace(/\s+/g, ' ').slice(0, n);

const issues = files.filter((f) => /issues\.json$/.test(f)).flatMap((f) => listOf(readJson(f), 'issues'));
const pageFile = files.find((f) => /confluence-pages\.json$/.test(f));
const pages = pageFile ? listOf(readJson(pageFile), 'pages') : [];
const gt = readJson(files.find((f) => /ground-truth\.json$/.test(f)));
const gtDecisionLocs = new Set(gt.decisions.flatMap((d) => arr(d.location)));
const decLoc = new Map(gt.decisions.map((d) => [d.id, arr(d.location)]));

const items = [
  ...issues.map((i) => ({ kind: 'issue', order: i.createdOrder ?? 0, issue: i })),
  ...pages.map((p) => ({ kind: 'page', order: p.createdOrder ?? 0, page: p })),
].sort((a, b) => a.order - b.order);

const timeline = [];
for (const it of items) {
  if (it.kind === 'issue') {
    const i = it.issue;
    const ctx = `${i.summary} ${(i.labels || []).join(' ')}`;
    timeline.push({ kind: 'issue', id: i.seedId, order: it.order, text: `${i.summary}\n${i.description || ''}`, context: ctx, prev: '' });
    let prev = `${i.summary}\n${i.description || ''}`;
    (i.comments || []).forEach((c, idx) => {
      timeline.push({ kind: 'comment', id: c.seedCommentId, order: it.order + (idx + 1) / 1000, text: c.body, context: ctx, prev });
      prev = c.body;
    });
  } else {
    timeline.push({ kind: 'page', id: it.page.seedId, order: it.order, text: it.page.body, context: it.page.title, prev: '' });
  }
}
const unitById = new Map(timeline.map((u) => [u.id, u]));

function run(mode) {
  const corpus = new Corpus();
  timeline.forEach((u) => corpus.addDoc(u.text));
  const store = new DecisionStore(corpus);
  const results = [];
  const analysis = new Map();
  for (const u of timeline) {
    if (u.kind !== 'page') {
      results.push({ unit: u, cands: findConflicts(store, { text: u.text, order: u.order, location: u.id, kind: u.kind }) });
    }
    const a = analyseText(u.text, { prev: u.prev });
    analysis.set(u.id, a);
    const isDecision = mode === 'oracle' ? gtDecisionLocs.has(u.id) : a.score >= DEFAULT_THRESHOLD;
    if (isDecision) store.add({ id: u.id, location: u.id, order: u.order, text: a.best || u.text, context: u.context, score: a.score });
  }
  return { store, results, analysis };
}

function metrics(results, T) {
  const byId = new Map(results.map((r) => [r.unit.id, r]));
  const alertsFor = (id) => (byId.has(id) ? byId.get(id).cands.filter((c) => c.tier === 'alert' && c.score >= T).slice(0, 3) : []);
  const shortFor = (id) => (byId.has(id) ? shortlist(byId.get(id).cands) : []);
  const labelled = new Set();

  const conflicts = gt.conflicts.map((c) => {
    const trig = arr(c.triggerLocation);
    trig.forEach((t) => labelled.add(t));
    const wanted = decLoc.get(c.decisionId) || [];
    const al = trig.flatMap(alertsFor);
    const sl = trig.flatMap(shortFor);
    return { c, trig, wanted, al, sl, strict: al.some((a) => wanted.includes(a.decision.location)), loose: al.length > 0, inShort: sl.some((a) => wanted.includes(a.decision.location)) };
  });
  const nm = (gt.nearMisses || []).map((n) => {
    const trig = arr(n.triggerLocation);
    trig.forEach((t) => labelled.add(t));
    return { n, trig, al: trig.flatMap(alertsFor) };
  });
  (gt.decoys || []).forEach((d) => arr(d.locations).forEach((t) => labelled.add(t)));
  const other = [];
  for (const r of results) if (!labelled.has(r.unit.id)) {
    const al = alertsFor(r.unit.id);
    if (al.length) other.push({ id: r.unit.id, al });
  }
  return {
    found: conflicts.filter((x) => x.strict).length,
    right: conflicts.filter((x) => x.loose).length,
    inShort: conflicts.filter((x) => x.inShort).length,
    nmAlerts: nm.filter((x) => x.al.length).length,
    other: other.length,
    triggers: results.length,
    conflicts,
    nm,
    otherList: other,
  };
}

function sweep(label, results) {
  console.log(`\n=== ${label} ===`);
  const m0 = metrics(results, ALERT_T);
  console.log(`  shortlist recall@5 (correct decision among top candidates): ${m0.inShort}/${gt.conflicts.length}`);
  for (const T of SWEEP) {
    const m = metrics(results, T);
    console.log(`  alert T=${T}: conflicts found ${m.found}/${gt.conflicts.length} | near-miss false alerts ${m.nmAlerts}/${(gt.nearMisses || []).length} | other alerts ${m.other} (${((100 * m.other) / m.triggers).toFixed(1)} per 100 triggers)`);
  }
}

const showCand = (c) =>
  `[${c.tier}] score=${c.score.toFixed(1)} cov=${(c.coverage * 100).toFixed(0)}% dec=${c.decision.location} [${c.decision.status}] "${short(c.decision.text, 90)}"\n        ${c.reasons.join(' | ')}${c.why.length ? '\n        gates: ' + c.why.join(', ') : ''}`;

const detected = run('detected');
const oracle = run('oracle');
console.log(`Timeline: ${timeline.length} units | decisions stored: detected ${detected.store.decisions.length}, oracle ${oracle.store.decisions.length}`);
sweep('DETECTED decisions (real pipeline)', detected.results);
sweep('ORACLE decisions (ground truth; isolates retrieval)', oracle.results);

// Decision detection quality
const storedLocs = new Set(detected.store.decisions.map((d) => d.location));
const tp = [...gtDecisionLocs].filter((l) => storedLocs.has(l)).length;
const fp = detected.store.decisions.filter((d) => !gtDecisionLocs.has(d.location)).length;
console.log(`\nDETECTOR: precision ${(tp / (tp + fp || 1)).toFixed(2)}, recall ${(tp / gtDecisionLocs.size).toFixed(2)} (${tp}/${gtDecisionLocs.size} decisions, ${fp} false)`);
console.log('MISSED DECISIONS (with the detector\'s reasons):');
[...gtDecisionLocs].filter((l) => !storedLocs.has(l)).forEach((l) => {
  const a = detected.analysis.get(l);
  console.log(`  ${l} score=${a ? a.score.toFixed(2) : '?'} | "${short(a ? a.best : '', 100)}"\n      ${a ? a.reasons.join(', ') : ''}`);
});

const resById = new Map(detected.results.map((r) => [r.unit.id, r]));
const m = metrics(detected.results, ALERT_T);
console.log(`\n##### DETAILS at alert threshold ${ALERT_T} (detected mode) #####`);
console.log('\nCONFLICTS:');
for (const x of m.conflicts) {
  const stored = detected.store.decisions.some((d) => x.wanted.includes(d.location));
  console.log(`  ${x.c.id} trigger=${x.trig.join(',')} -> ${x.strict ? 'FOUND' : x.loose ? 'alert at right place, wrong decision' : x.inShort ? 'in shortlist but no alert' : 'MISSED'}${stored ? '' : '  (its decision was NOT detected)'}`);
  if (!x.strict) {
    const t = unitById.get(x.trig[0]);
    if (t) console.log(`     trigger: "${short(t.text, 110)}"`);
    (resById.get(x.trig[0]) || { cands: [] }).cands.slice(0, 2).forEach((c) => console.log(`     top: ${showCand(c)}`));
  }
}
console.log('\nNEAR-MISSES THAT WRONGLY ALERTED:');
m.nm.filter((x) => x.al.length).forEach((x) => {
  console.log(`  ${x.n.id} trigger=${x.trig.join(',')}`);
  console.log(`     ${showCand(x.al[0])}`);
});
console.log(`\nOTHER (UNLABELLED) ALERTS, first 6 of ${m.otherList.length}:`);
m.otherList.slice(0, 6).forEach((x) => {
  console.log(`  ${x.id}: "${short(unitById.get(x.id).text, 80)}"`);
  console.log(`     ${showCand(x.al[0])}`);
});