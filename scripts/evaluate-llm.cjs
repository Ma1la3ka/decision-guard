// Evaluates the LLM-powered pipeline against ground truth.
//   node scripts/evaluate-llm.cjs [folder] [--plan] [--all] [--k=8] [--batch=25] [--jbatch=15] [--audit[=25]] [--no-arbiter] [--mock]
// Needs: set GEMINI_API_KEY=...   (optional: GEMINI_MODEL, LLM_RPM, LLM_RPD)
const { loadSeed, arr, short } = require('./lib/seed.cjs');
const { Corpus } = require('../src/engine/text');
const { DecisionStore } = require('../src/engine/store');
const { findConflicts } = require('../src/engine/retrieval');
const client = require('../src/engine/llm/client');
const { extractDecisions, judgeConflicts, chunk } = require('../src/engine/llm/tasks');

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const val = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? Number(a.split('=')[1]) : d; };
const folder = args.find((a) => !a.startsWith('--')) || 'seed';
const K = val('k', 8);
const BATCH = val('batch', 25);
const JUDGE_BATCH = val('jbatch', 15);
const AUDIT = args.some((a) => a.startsWith('--audit'));
const AUDIT_N = val('audit', 25);

const { timeline, unitById, gt, gtDecisionLocs, decLoc } = loadSeed(folder);

if (flag('mock')) {
  // Offline stand-in for the model, only to exercise the pipeline without spending quota.
  client.setTransport(async ({ system, prompt }) => {
    const json = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1).replace(/^Work items:\s*/, '') || '[]');
    let out;
    if (/find recorded DECISIONS/.test(system)) {
      out = json.map((it) => {
        const hit = /decid|decision:|lets not|only store|webhooks only/i.test(it.text);
        const q = it.text.replace(/\[[^\]]+\]\s*/, '').slice(0, 60);
        return { id: it.id, decisions: hit ? [{ kind: 'team_decision', summary: q, rationale: '', quote: q, confidence: 0.9, restricts: [], requires: [] }] : [] };
      });
    } else if (/REQUESTS work/.test(system)) {
      out = json.map((x) => ({ id: x.id, verdict: 'recorded_decision' }));
    } else {
      out = json.map((w) => ({ work_id: w.work_id, findings: [] }));
    }
    return { text: JSON.stringify(out), promptTokens: 1000, outputTokens: 200 };
  });
}

const c = client.cfg();
const extractCalls = Math.ceil(timeline.length / BATCH);
console.log(`Model ${c.model} | limits assumed ${c.rpm} RPM, ${c.rpd} RPD | timeline ${timeline.length} units`);
console.log(`Plan: ~${extractCalls} extraction calls + ~${Math.ceil(timeline.filter((u) => u.kind !== 'page').length / JUDGE_BATCH)} verdict calls (upper bound; cached batches are free)`);
if (flag('plan')) process.exit(0);

(async () => {
  try {
    // ---- 1. Decision extraction ----------------------------------------------------------
    const { decisions: found, stats: es } = await extractDecisions(timeline, {
      batchSize: BATCH,
      arbiter: !flag('no-arbiter'),
      onBatch: (s) => process.stdout.write(`\r  extraction batch ${s.batches}`),
    });
    console.log(`\nExtraction done. Unverified/low-confidence dropped: ${es.dropped}. Candidates by kind: ${JSON.stringify(es.byKind)}. Ticket arbiter: ${es.demoted}/${es.arbitrated} ticket statements demoted to requested work`);

    // Only team-level decisions feed conflict alerts; local (implementation-detail) ones are kept aside.
    const teamOf = (id) => (found.get(id) || []).filter((d) => d.kind === 'team_decision');
    const predicted = new Set([...found].filter(([id]) => teamOf(id).length).map(([id]) => id));
    const localOnly = new Set([...found].filter(([id, v]) => v.length && !teamOf(id).length).map(([id]) => id));
    const noise = new Set(arr(gt.noiseLookalikes));
    const tp = [...gtDecisionLocs].filter((l) => predicted.has(l)).length;
    const asLocal = [...gtDecisionLocs].filter((l) => localOnly.has(l)).length;
    const extra = [...predicted].filter((l) => !gtDecisionLocs.has(l));
    const noiseHits = extra.filter((l) => noise.has(l)); // known NON-decisions that were flagged: real errors
    const unlabelled = extra.filter((l) => !noise.has(l)); // not labelled either way: may be real decisions
    const fnList = [...gtDecisionLocs].filter((l) => !predicted.has(l));
    console.log(`\nLLM DETECTOR (team decisions only): recall ${(tp / gtDecisionLocs.size).toFixed(2)} (${tp}/${gtDecisionLocs.size} labelled decisions found; ${asLocal} classed as local-only)`);
    console.log(`  known non-decisions wrongly flagged: ${noiseHits.length}/${noise.size}`);
    console.log(`  flagged but unlabelled in ground truth: ${unlabelled.length}  (precision unknown until audited: run with --audit)`);
    console.log('MISSED (as team decisions):');
    fnList.forEach((l) => console.log(`  ${l}${localOnly.has(l) ? ' [local]' : ''}: "${short(unitById.get(l).text, 100)}"`));
    console.log('KNOWN NON-DECISIONS WRONGLY FLAGGED:');
    noiseHits.slice(0, 10).forEach((l) => console.log(`  ${l}: ${short(teamOf(l)[0].summary, 110)}`));
    if (AUDIT) {
      // Deterministic random sample so the same units are shown every run.
      let seed = 7;
      const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
      const pool = [...unlabelled].sort();
      for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
      console.log(`\nAUDIT SAMPLE (${Math.min(AUDIT_N, pool.length)} of ${pool.length} unlabelled team decisions). Mark each: real team decision (Y), local detail (L) or not a decision (N)`);
      pool.slice(0, AUDIT_N).forEach((l, i) => {
        const d = teamOf(l)[0];
        console.log(`  ${String(i + 1).padStart(2)}. ${l} | ${short(d.summary, 100)} | "${short(d.quote, 80)}"`);
      });
    }

    // ---- 2. Build the decision store from LLM output ---------------------------------------
    const corpus = new Corpus();
    timeline.forEach((u) => corpus.addDoc(u.text));
    const store = new DecisionStore(corpus);
    const decById = new Map();
    for (const u of timeline) {
      teamOf(u.id).forEach((d, n) => {
        const id = `${u.id}#${n + 1}`;
        const rec = store.add({ id, location: u.id, order: u.order, text: `${d.summary}. ${d.rationale}. ${d.quote}`, context: u.context });
        decById.set(id, { ...d, id, location: u.id, order: u.order, sourceText: u.text, rec });
      });
    }
    const orderOf = (id) => (decById.get(id) || {}).order;

    // ---- 3. Verdicts ------------------------------------------------------------------------
    const items = [];
    const decisionsForJudge = new Map();
    for (const u of timeline) {
      if (u.kind === 'page') continue;
      const earlier = store.decisions.filter((d) => d.location !== u.id && d.order < u.order);
      if (!earlier.length) continue;
      let cands;
      if (flag('all')) cands = earlier;
      else cands = findConflicts(store, { text: u.text, order: u.order, location: u.id, kind: u.kind }).slice(0, K).map((x) => x.decision);
      if (!cands.length) continue;
      const ids = cands.map((d) => d.id);
      items.push({ id: u.id, text: u.text, candidates: ids });
      for (const d of cands) {
        const base = decById.get(d.id);
        const sup = d.supersededBy && orderOf(d.supersededBy) < u.order ? decById.get(d.supersededBy) : null;
        // status as of this work item's time (a decision may be replaced later)
        decisionsForJudge.set(d.id, { ...base, status: sup ? 'superseded' : 'active', replacedBy: sup ? sup.summary : undefined });
      }
    }
    // Per-item status can differ in time; use the latest view per decision for the prompt (conservative).
    const { findings, stats: js } = await judgeConflicts(items, decisionsForJudge, {
      batchSize: JUDGE_BATCH,
      onBatch: (s) => process.stdout.write(`\r  verdict batch ${s.batches}`),
    });
    console.log(`\nVerdicts done for ${items.length} work items. Unverified/low-confidence findings dropped: ${js.dropped}`);

    // ---- 4. Score ----------------------------------------------------------------------------
    const locOf = (decId) => (decById.get(decId) || {}).location;
    const parentOf = (id) => id.replace(/-C\d+$/, ''); // comment id -> its issue id
    const alertsFor = (id) => findings.get(id) || [];
    const labelled = new Set();
    const conflictRows = gt.conflicts.map((cf) => {
      const trig = arr(cf.triggerLocation);
      trig.forEach((t) => labelled.add(t));
      const wanted = decLoc.get(cf.decisionId) || [];
      const al = trig.flatMap(alertsFor);
      const shown = trig.flatMap((t) => (items.find((i) => i.id === t) || { candidates: [] }).candidates);
      return {
        cf, trig, wanted, al,
        found: al.some((f) => wanted.includes(locOf(f.decision_id))),
        any: al.length > 0,
        shortlisted: shown.some((id) => wanted.includes(locOf(id))),
      };
    });
    const nmRows = (gt.nearMisses || []).map((n) => {
      const trig = arr(n.triggerLocation);
      trig.forEach((t) => labelled.add(t));
      return { n, trig, al: trig.flatMap(alertsFor) };
    });
    (gt.decoys || []).forEach((d) => arr(d.locations).forEach((t) => labelled.add(t)));

    // Alerts on other items. A later comment in the same issue about the same decision is a thread
    // continuation, not a new alert (one alert per issue + decision).
    const labelledParents = new Set([...labelled].map(parentOf));
    const seen = new Set();
    const other = [];
    let continuations = 0;
    for (const it of items) {
      if (labelled.has(it.id)) continue;
      for (const f of alertsFor(it.id)) {
        const key = `${parentOf(it.id)}|${locOf(f.decision_id)}`;
        if (labelledParents.has(parentOf(it.id))) { continuations++; continue; }
        if (seen.has(key)) continue;
        seen.add(key);
        other.push({ id: it.id, f });
      }
    }

    const strict = conflictRows.filter((r) => r.found).length;
    const right = conflictRows.filter((r) => r.any).length;
    console.log(`\n=== RESULT (${flag('all') ? 'all earlier decisions' : `lexical shortlist K=${K}`} -> LLM verdict) ===`);
    console.log(`  conflicts: exact decision ${strict}/${gt.conflicts.length} | alert on the right item ${right}/${gt.conflicts.length} | correct decision was shortlisted ${conflictRows.filter((r) => r.shortlisted).length}/${gt.conflicts.length}`);
    console.log(`  near-miss false alerts ${nmRows.filter((r) => r.al.length).length}/${(gt.nearMisses || []).length} | new alerts elsewhere (one per issue+decision) ${other.length} (${((100 * other.length) / (items.length || 1)).toFixed(1)} per 100 triggers) | thread continuations folded in ${continuations}`);
    console.log('\nCONFLICTS:');
    for (const r of conflictRows) {
      console.log(`  ${r.cf.id} trigger=${r.trig.join(',')} -> ${r.found ? 'FOUND' : r.any ? 'alert on right item, different decision' : 'MISSED'}  [correct decision shortlisted: ${r.shortlisted ? 'yes' : 'NO'}; detected as decision: ${r.wanted.some((l) => predicted.has(l)) ? 'yes' : 'NO'}]`);
      r.al.slice(0, 1).forEach((f) => console.log(`     ${f.confidence.toFixed(2)} ${short(f.reason, 150)}`));
    }
    console.log('\nNEAR-MISSES THAT WRONGLY ALERTED:');
    nmRows.filter((r) => r.al.length).forEach((r) => console.log(`  ${r.n.id} ${r.trig.join(',')}: ${short(r.al[0].reason, 160)}`));
    console.log(`\nNEW ALERTS ELSEWHERE (first 8 of ${other.length}):`);
    other.slice(0, 8).forEach((x) => console.log(`  ${x.id}: "${short(unitById.get(x.id).text, 70)}"\n     ${short(x.f.reason, 160)}`));
  } catch (e) {
    if (e instanceof client.QuotaError) console.error(`\nSTOPPED: ${e.message}`);
    else console.error('\nFAILED:', e.message);
    process.exitCode = 1;
  } finally {
    const s = client.stats;
    console.log(`\nUsage: ${s.calls} API calls, ${s.cached} cache hits, ${s.promptTokens} prompt tokens, ${s.outputTokens} output tokens (24h calls: ${client.callsLast24h()})`);
  }
})();