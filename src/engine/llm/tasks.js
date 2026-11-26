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

const SYSTEM_JUDGE = `You check whether NEW WORK (a ticket or comment) would contradict recorded team DECISIONS.

For each work item you get candidate decision ids. Report a finding ONLY when carrying out the work as described would violate, undermine or reverse that decision. Decide by meaning, not by shared words: different words can name the same thing (a specific database product is a kind of data store; an SDK that sends emails or phone numbers handles personal data).

Each decision may list "restricts" (what it rules out) and "requires" (what it mandates). Use them: work that does or introduces something the decision restricts, or drops something it requires, is a conflict candidate. Then check SCOPE: read what kind of data, system or situation the decision covers. If the work does the restricted thing for the same kind of data or system, it conflicts, even when the work is a different feature or uses a specific product of the restricted category. If the work concerns clearly different data or a different system, it does not.

NOT a conflict: work that complies with the decision; work that removes or avoids what the decision forbids; work that only mentions the same topic; work outside the scope the decision covers; work that merely implements or references the decision. Never report a conflict against a decision whose status is "superseded"; if the work follows a superseded decision, check whether it conflicts with the decision that replaced it.

Judge only what the author actually commits to doing. Ignore text that is explicitly a brainstorm, idea, question or hypothetical ("what if", "maybe", "brainstorm", "thinking about"). Ignore venting, complaints, and reports about something someone ELSE did or plans: the author is not committing to the work.
Be strict: when unsure, report nothing. Wrong alerts make people ignore the tool.

For each finding give: decision_id, confidence 0-1, a one-sentence reason a teammate can read in a notification, a VERBATIM quote from the work text that causes the conflict (work_evidence) and a VERBATIM quote from the decision (decision_evidence).

Return ONLY a JSON array with one object for EVERY work id:
[{"work_id":"<id>","findings":[{"decision_id":"<id>","confidence":0.9,"reason":"...","work_evidence":"...","decision_evidence":"..."}]}]
Use "findings":[] when none.`;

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
async function judgeConflicts(items, decisionsById, { batchSize = 20, minConfidence = 0.7, onBatch } = {}) {
  const out = new Map();
  const stats = { batches: 0, dropped: 0 };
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
        if (!okId || !okWork || !okDec || Number(f.confidence) < minConfidence) { stats.dropped++; continue; }
        kept.push({ decision_id: f.decision_id, confidence: Number(f.confidence), reason: String(f.reason || ''), work_evidence: String(f.work_evidence), decision_evidence: String(f.decision_evidence) });
      }
      out.set(r.work_id, kept);
    }
    if (onBatch) onBatch(stats);
  }
  return { findings: out, stats };
}

module.exports = { extractDecisions, judgeConflicts, quoteOk, chunk };