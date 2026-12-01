// LLM tasks: decision extraction and conflict verdicts, with evidence verification.
// Prompts are domain-neutral on purpose (no seed-specific wording).
const { generateJson, validationError } = require('./client');

const norm = (s) => String(s || '').toLowerCase().replace(/\[[^\]]{1,40}\]/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();

// A quote is verified only if it really appears in the source (ellipses allowed between pieces).
function quoteOk(quote, source) {
  const segs = String(quote || '').split(/\.\.\.|…/).map(norm).filter((s) => s.length >= 6);
  if (!segs.length) return false;
  const src = norm(source);
  return segs.every((s) => src.includes(s));
}

const chunk = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n) + ' [...]' : String(s || ''));

const KINDS = ['team_decision', 'local_decision', 'restatement', 'status_or_plan', 'logistics'];
const SRC = { issue: 'ticket', comment: 'comment', page: 'document' };

const SYSTEM_EXTRACT = `You read comments, ticket descriptions and documents from a software team's Jira and Confluence and find recorded DECISIONS.

List every candidate commitment you find in a text and classify each one with "kind":
- "team_decision": the team (or someone with authority for it) commits to a course of action or rules one out, and the choice binds OTHER work beyond this one ticket: choosing X over Y, adopting or banning a technology, practice or process, setting a policy or rule (security, privacy, data, architecture, process), or replacing an earlier decision. It may be informal ("ok lets not do X, too expensive") or implicit (a rule stated as fact, with its reason).
- "local_decision": a genuine choice, but a detail of implementing one ticket (a naming choice, a page size, a fix approach, a code-level technique) that nobody else's work depends on.
- "restatement": only points to, cites or re-applies a decision made elsewhere (an RFC, earlier notes, an earlier thread, "as agreed", "per section 4", "this is what the RFC asks for").
- "status_or_plan": reports progress, says what someone will do next, accepts or describes a task, or describes work to be done.
- "logistics": scheduling, meetings, who does what when.

Do not list at all: questions, ideas still being discussed ("should we...", "maybe..."), hypotheticals, lists of options, decisions explicitly pending or postponed, opinions without commitment, hearsay or someone misremembering a decision.

Each item has a "source". A "ticket" holds the work being asked for: its own request is NOT a decision. From a ticket, list a team_decision only if it records a choice the team already made (for example an explicit "Decision:" or "agreed in ..."); otherwise classify what the ticket asks for as "status_or_plan".

Use the "previous" field (the message being replied to) only to understand what a reply answers. Judge only the "text". A text may contain several candidates (for example a decisions table): list each separately. Most texts contain none.

For every candidate give: kind, a one-sentence summary written as a rule, the reason if stated or clearly implied, a VERBATIM quote from the text that records it (copy the exact words, never paraphrase), a confidence from 0 to 1, what it rules out ("restricts") and what it mandates ("requires") as short phrases.

Return ONLY a JSON array with one object for EVERY input id, in this form:
[{"id":"<id>","decisions":[{"kind":"team_decision","summary":"...","rationale":"...","quote":"...","confidence":0.9,"restricts":["..."],"requires":["..."]}]}]
Use "decisions":[] when the text has none.`;

const SYSTEM_ARBITER = `A Jira ticket description normally REQUESTS work. Sometimes it also RECORDS a decision that is already settled (a design rule, a constraint, an agreed approach with its reasons). For each statement taken from a ticket, decide which it is.

- "recorded_decision": the statement is a rule or choice presented as settled and binding beyond this ticket, or a design constraint the ticket documents. Example: "Raw values stay in memory only and are discarded; a leak would be our worst case." Example: "Decision: reports are generated nightly, never on demand."
- "requested_work": the statement is what the ticket asks the team to build, change or approve, a proposed approach, or a requirement of the work being requested. Example: "Add polling of the status endpoint every 5 seconds." Example: "Use a document database for the new event stream to avoid migrations." Example: "The new project must be hosted in region X."

Test: is the statement the thing under review in this ticket (requested_work), or a settled rule that this ticket documents or must respect (recorded_decision)?

Return ONLY a JSON array with one object for EVERY id: [{"id":"<id>","verdict":"recorded_decision"}] or [{"id":"<id>","verdict":"requested_work"}].`;

const SYSTEM_JUDGE = `You check whether NEW WORK (a ticket or comment) conflicts with recorded team DECISIONS. A false alarm costs more than a missed warning: people stop trusting a tool that cries wolf.

For each work item you get candidate decision ids. Decide by meaning, not by shared words: different words can name the same thing (a specific database product is a kind of data store; an SDK that sends emails or phone numbers handles personal data).

Each decision may list "restricts" (what it rules out) and "requires" (what it mandates). Use them.

THE RULES, in order:
1. The work text ITSELF must describe doing, adding, changing, keeping or dropping something that the decision rules out or requires. If the text only reports status ("patched", "ready", "retested", "will update the wording"), asks a question, points to another ticket, or describes a test, it is NOT a conflict.
2. NEVER report because evidence of compliance is missing. Not mentioning a review, a check or an approval does not mean it was skipped. Judge only what the text says is being done.
3. Check SCOPE before anything else. Read what kind of data, system, actor or situation the decision covers (a decision about outpatient dispensing does not cover quarantine; a decision about lookup columns does not cover a timeseries table; a limit of N requests per minute is not exceeded by exactly N). If the work concerns something different, report nothing.
4. Work that complies, mitigates, removes or avoids what the decision forbids is NOT a conflict (moving a banned item to quarantine instead of dispensing it complies).
5. Ignore text that is explicitly a brainstorm, idea, question or hypothetical, and venting or reports about what someone ELSE did. The author must be committing to the work.
6. Never report against a decision whose status is "superseded"; if the work follows a superseded decision, check whether it conflicts with the decision that replaced it.

Give each finding a "strength":
- "conflict": carrying out the work exactly as written would clearly violate the decision, and you can quote the words that describe the violating action.
- "related": same topic and a teammate would benefit from a reminder of the decision, but the work as written does not clearly violate it (for example the goal implies something the decision forbids, or the scope is unclear).
When unsure between "conflict" and "related", choose "related". When unsure whether it is even related, report nothing.

For each finding give: decision_id, strength, confidence 0-1, a one-sentence reason a teammate can read in a notification, a VERBATIM quote from the work text that describes the action (work_evidence: the words that DO the thing, not a generic phrase) and a VERBATIM quote from the decision (decision_evidence).

Return ONLY a JSON array with one object for EVERY work id:
[{"work_id":"<id>","findings":[{"decision_id":"<id>","strength":"conflict","confidence":0.9,"reason":"...","work_evidence":"...","decision_evidence":"..."}]}]
Use "findings":[] when none.`;

// Reasons that only complain about missing evidence are never a clear conflict.
const ABSENCE = /(does not|doesn't|did not|fails to|without)\s+(provide|include|mention|specify|show|state|give)\b|\bno evidence\b|\bwithout (any )?evidence\b|\black of evidence\b/i;

// units: [{ id, text, prev }] -> Map(id -> [verified decisions])
async function extractDecisions(units, { batchSize = 25, minConfidence = 0.6, arbiter = true, onBatch } = {}) {
  const out = new Map();
  const stats = { batches: 0, dropped: 0, byKind: {}, arbitrated: 0, demoted: 0 };
  const byId = new Map(units.map((u) => [u.id, u]));
  for (const batch of chunk(units, batchSize)) {
    const items = batch.map((u) => ({ id: u.id, source: SRC[u.kind] || 'comment', previous: clip(u.prev, 300), text: clip(u.text, 3500) }));
    const { data } = await generateJson({
      task: 'extract',
      system: SYSTEM_EXTRACT,
      prompt: `Items:\n${JSON.stringify(items)}`,
      validate: (d) => {
        if (!Array.isArray(d)) throw validationError('not an array');
        const ids = new Set(d.map((x) => x && x.id));
        for (const it of items) if (!ids.has(it.id)) throw validationError('missing id ' + it.id);
        for (const x of d) if (!x || !Array.isArray(x.decisions)) throw validationError('bad item');
      },
    });
    stats.batches++;
    for (const r of data) {
      const u = byId.get(r.id);
      if (!u) continue;
      const kept = [];
      for (const d of r.decisions) {
        const okQuote = quoteOk(d.quote, u.text);
        if (!d.summary || !okQuote || Number(d.confidence) < minConfidence) { stats.dropped++; continue; }
        const kind = KINDS.includes(d.kind) ? d.kind : 'local_decision';
        stats.byKind[kind] = (stats.byKind[kind] || 0) + 1;
        if (kind !== 'team_decision' && kind !== 'local_decision') continue; // restatements, plans, logistics are not decisions
        kept.push({ kind, summary: String(d.summary), rationale: String(d.rationale || ''), quote: String(d.quote), confidence: Number(d.confidence), restricts: d.restricts || [], requires: d.requires || [] });
      }
      out.set(r.id, kept);
    }
    if (onBatch) onBatch(stats);
  }

  // Second pass for decisions that came from ticket descriptions: is it settled, or the work being requested?
  if (arbiter) {
    const cand = [];
    for (const [id, list] of out) {
      const u = byId.get(id);
      if (!u || u.kind !== 'issue') continue;
      list.forEach((d, n) => { if (d.kind === 'team_decision') cand.push({ ref: `${id}#${n + 1}`, id, n, u, d }); });
    }
    for (const batch of chunk(cand, 25)) {
      const items = batch.map((x) => ({ id: x.ref, ticket: clip(x.u.text, 1200), statement: x.d.summary, quote: x.d.quote }));
      const { data } = await generateJson({
        task: 'arbiter',
        system: SYSTEM_ARBITER,
        prompt: `Statements:\n${JSON.stringify(items)}`,
        validate: (d) => {
          if (!Array.isArray(d)) throw validationError('not an array');
          const ids = new Set(d.map((x) => x && x.id));
          for (const it of items) if (!ids.has(it.id)) throw validationError('missing id ' + it.id);
        },
      });
      const verdict = new Map(data.map((r) => [r.id, r.verdict]));
      for (const x of batch) {
        stats.arbitrated++;
        if (verdict.get(x.ref) === 'requested_work') {
          x.d.kind = 'status_or_plan'; // the ticket's own request is not a decision
          stats.demoted++;
        }
      }
      if (onBatch) onBatch({ ...stats, batches: stats.batches });
    }
    for (const [id, list] of out) out.set(id, list.filter((d) => d.kind === 'team_decision' || d.kind === 'local_decision'));
  }
  return { decisions: out, stats };
}

const short = (arr) => (Array.isArray(arr) ? arr.map(String).filter(Boolean).slice(0, 6) : []);

// items: [{ id, text, candidates: [decisionId] }]; decisionsById: Map(id -> {summary, rationale, quote, restricts, requires, status, replacedBy})
// Each kept finding has strength 'conflict' (red) or 'related' (a quiet reminder).
async function judgeConflicts(items, decisionsById, { batchSize = 20, minConflict = 0.7, minRelated = 0.6, onBatch } = {}) {
  const out = new Map();
  const stats = { batches: 0, dropped: 0, downgraded: 0 };
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const batch of chunk(items, batchSize)) {
    const ids = new Set(batch.flatMap((b) => b.candidates));
    const decisions = {};
    for (const id of ids) {
      const d = decisionsById.get(id);
      if (!d) continue;
      const restricts = short(d.restricts);
      const requires = short(d.requires);
      decisions[id] = {
        summary: d.summary,
        rationale: d.rationale,
        quote: d.quote,
        status: d.status,
        ...(restricts.length ? { restricts } : {}),
        ...(requires.length ? { requires } : {}),
        ...(d.replacedBy ? { replaced_by: d.replacedBy } : {}),
      };
    }
    const work = batch.map((b) => ({ work_id: b.id, text: clip(b.text, 1800), candidate_ids: b.candidates }));
    const { data } = await generateJson({
      task: 'judge',
      system: SYSTEM_JUDGE,
      prompt: `Decisions:\n${JSON.stringify(decisions)}\n\nWork items:\n${JSON.stringify(work)}`,
      validate: (d) => {
        if (!Array.isArray(d)) throw validationError('not an array');
        const got = new Set(d.map((x) => x && x.work_id));
        for (const w of work) if (!got.has(w.work_id)) throw validationError('missing work id ' + w.work_id);
        for (const x of d) if (!x || !Array.isArray(x.findings)) throw validationError('bad item');
      },
    });
    stats.batches++;
    for (const r of data) {
      const it = byId.get(r.work_id);
      if (!it) continue;
      const kept = [];
      for (const f of r.findings) {
        const dec = decisionsById.get(f.decision_id);
        const okId = dec && it.candidates.includes(f.decision_id);
        const okWork = quoteOk(f.work_evidence, it.text);
        const okDec = quoteOk(f.decision_evidence, `${dec ? dec.summary : ''} ${dec ? dec.rationale : ''} ${dec ? dec.quote : ''} ${dec ? dec.sourceText || '' : ''}`);
        let strength = f.strength === 'related' ? 'related' : 'conflict';
        // A reason that only complains about missing evidence is never a clear conflict.
        if (strength === 'conflict' && ABSENCE.test(String(f.reason || ''))) { strength = 'related'; stats.downgraded++; }
        const need = strength === 'conflict' ? minConflict : minRelated;
        if (!okId || !okWork || !okDec || Number(f.confidence) < need) { stats.dropped++; continue; }
        kept.push({
          decision_id: f.decision_id,
          strength,
          confidence: Number(f.confidence),
          reason: String(f.reason || ''),
          work_evidence: String(f.work_evidence),
          decision_evidence: String(f.decision_evidence),
        });
      }
      out.set(r.work_id, kept);
    }
    if (onBatch) onBatch(stats);
  }
  return { findings: out, stats };
}

module.exports = { extractDecisions, judgeConflicts, quoteOk, chunk };