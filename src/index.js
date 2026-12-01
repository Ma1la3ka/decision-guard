import api, { route } from '@forge/api';
import { Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import { flattenAdf } from './engine/adf';
import { analyseText, DEFAULT_THRESHOLD } from './engine/detector';
import { Corpus } from './engine/text';
import { DecisionStore } from './engine/store';
import { findConflicts } from './engine/retrieval';
import { extractDecisions, judgeConflicts } from './engine/llm/tasks';
import { setStore, configure } from './engine/llm/client';
import { embedQuery, ensureVectors, rankBySimilarity } from './engine/embed';
import { kvsStore } from './store/llmstore';
import { saveDecision, listDecisions, removeDecision, decisionKey } from './store/decisions';
import { saveAlert, removeAlertsWhere } from './store/alerts';

export { handler } from './resolvers';

setStore(kvsStore); // LLM cache + usage live in Forge storage
configure({ retryBaseMs: 3000, lastTries: 3, requestTimeoutMs: 20000 }); // functions have a time limit

const queue = new Queue({ key: 'capture-queue' });
const SEMANTIC_K = 6;
const LEXICAL_K = 4;
const FALLBACK_K = 12;
const EXTRACT_BUDGET_MS = 40000;
const JUDGE_BUDGET_MS = 65000;

const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n) : String(s || ''));
const withTimeout = (p, ms, label) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms / 1000}s`)), ms))]);

// Text not worth an AI call: very short, or a bare acknowledgement.
const TRIVIAL = /^(ok|okay|thanks|thank you|thx|noted|done|lgtm|\+1|sounds good|agreed|yes|yep|no|ack|will do|got it)\b[\s.!,]*$/i;
const stripName = (s) => String(s || '').replace(/^\s*\[[^\]]{1,40}\]\s*/, '').trim();
const isTrivial = (t) => {
  const s = stripName(t);
  return s.length < 25 || TRIVIAL.test(s);
};

// "Checking" marker: lets the panel show progress while a job runs. Best effort only.
const markChecking = async (issueId) => {
  try { await kvs.set(`checking:${issueId}`, { t: Date.now() }); } catch (e) { /* display only */ }
};
const clearChecking = async (issueId) => {
  try { await kvs.delete(`checking:${issueId}`); } catch (e) { /* display only */ }
};

// ---- Triggers: enqueue a small job and return fast ------------------------------------------
export async function onIssueCreated(event) {
  const issueId = event.issue && event.issue.id;
  console.log(`[trigger] issue CREATED issue=${issueId} key=${event.issue && event.issue.key}`);
  if (!issueId) return;
  await markChecking(String(issueId));
  await queue.push({ body: { type: 'issue', issueId: String(issueId) } });
}

export async function onComment(event) {
  const issueId = event.issue && event.issue.id;
  const commentId = event.comment && event.comment.id;
  console.log(`[trigger] comment issue=${issueId} comment=${commentId}`);
  if (!issueId || !commentId) return;
  await markChecking(String(issueId));
  await queue.push({ body: { type: 'comment', issueId: String(issueId), commentId: String(commentId) } });
}

export async function onCommentEdited(event) {
  const issueId = event.issue && event.issue.id;
  const commentId = event.comment && event.comment.id;
  console.log(`[trigger] comment EDITED issue=${issueId} comment=${commentId}`);
  if (!issueId || !commentId) return;
  await markChecking(String(issueId));
  await queue.push({ body: { type: 'comment', edited: true, issueId: String(issueId), commentId: String(commentId) } });
}

export async function onCommentDeleted(event) {
  const issueId = event.issue && event.issue.id;
  const commentId = event.comment && event.comment.id;
  console.log(`[trigger] comment DELETED issue=${issueId} comment=${commentId} payload=${JSON.stringify(event).slice(0, 200)}`);
  if (!commentId) return;
  await queue.push({ body: { type: 'remove', what: 'comment', commentId: String(commentId) } });
}

export async function onPage(event) {
  const pageId = event.content && event.content.id;
  console.log(`[trigger] page=${pageId}`);
  if (!pageId) return;
  await queue.push({ body: { type: 'page', pageId: String(pageId) } });
}

export async function onPageDeleted(event) {
  const pageId = event.content && event.content.id;
  console.log(`[trigger] page DELETED page=${pageId}`);
  if (!pageId) return;
  await queue.push({ body: { type: 'remove', what: 'page', pageId: String(pageId) } });
}

// ---- Fetchers ---------------------------------------------------------------------------------
async function fetchComment(issueId, commentId) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueId}/comment/${commentId}`);
  if (!res.ok) throw new Error(`Jira comment fetch ${res.status}`);
  const data = await res.json();
  return { text: flattenAdf(data.body) };
}

async function fetchIssue(issueId) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueId}?fields=summary`);
  if (!res.ok) return { key: null, summary: '' }; // display detail only: never fail the job for it
  const data = await res.json();
  return { key: data.key || null, summary: (data.fields && data.fields.summary) || '' };
}

// A whole ticket: title + description.
async function fetchIssueFull(issueId) {
  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueId}?fields=summary,description`);
  if (!res.ok) throw new Error(`Jira issue fetch ${res.status}`);
  const data = await res.json();
  const summary = (data.fields && data.fields.summary) || '';
  const desc = flattenAdf(data.fields && data.fields.description);
  return { key: data.key || null, text: `${summary}\n${desc}`.trim() };
}

async function fetchPage(pageId) {
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${pageId}?body-format=atlas_doc_format`);
  if (!res.ok) throw new Error(`Confluence page fetch ${res.status}`);
  const data = await res.json();
  const value = data.body && data.body.atlas_doc_format && data.body.atlas_doc_format.value;
  return { text: flattenAdf(value), title: data.title || '' }; // body only: the title is kept separately
}

// ---- Capture: AI first, rules as the fallback --------------------------------------------------
// kind: 'comment' | 'issue' | 'page'. Returns { ok, team }. ok=false means the AI could not run.
async function aiExtract(kind, text) {
  try {
    const { decisions } = await withTimeout(
      extractDecisions([{ id: 'u', kind, text, prev: '' }], { batchSize: 1 }),
      EXTRACT_BUDGET_MS,
      'AI extraction'
    );
    const team = (decisions.get('u') || []).find((d) => d.kind === 'team_decision') || null;
    return { ok: true, team };
  } catch (e) {
    console.warn(`[capture] AI extraction unavailable (${String(e.message).slice(0, 80)}), using rules`);
    return { ok: false, team: null };
  }
}

// A stored decision whose source no longer reads as a decision is removed.
// force = true when the AI itself judged the new text (so AI-found decisions can be dropped too).
async function dropIfStale(src, force) {
  const key = decisionKey(src);
  const existing = await kvs.get(key);
  if (!existing) return;
  if (!force && existing.origin === 'ai') return; // the rules cannot judge AI-found decisions
  await removeDecision(key);
  console.log(`[remove] ${key} is no longer a decision after the edit, removed`);
}

async function captureText(src, text, kind, title) {
  if (isTrivial(text)) {
    console.log(`[capture] ${decisionKey(src)}: skipped (trivial text)`);
    if (kind !== 'issue') await dropIfStale(src, false);
    return;
  }

  const ai = await aiExtract(kind, kind === 'page' && title ? `${title}\n${text}` : text);
  if (ai.ok) {
    if (ai.team) {
      const t = `${ai.team.summary}${ai.team.rationale ? ' ' + ai.team.rationale : ''}`.trim();
      const out = await saveDecision(src, { text: t, score: ai.team.confidence, reasons: ['AI extracted'], origin: 'ai' });
      console.log(`[store] ${out.saved ? (out.updated ? 'updated' : 'saved') : 'duplicate skipped'} ${out.key} via AI | ${t.slice(0, 80)}`);
    } else {
      console.log(`[capture] ${decisionKey(src)}: AI found no team decision`);
      if (kind !== 'issue') await dropIfStale(src, true);
    }
    return;
  }

  // Fallback: the keyword rules. Ticket descriptions are never saved by rules (they mostly request work).
  if (kind === 'issue') return;
  const r = analyseText(text);
  if (r.score >= DEFAULT_THRESHOLD) {
    const out = await saveDecision(src, { text: String(r.best), score: r.score, reasons: r.reasons, origin: 'rules' });
    console.log(`[store] ${out.saved ? (out.updated ? 'updated' : 'saved') : 'duplicate skipped'} ${out.key} via rules score=${r.score}`);
  } else {
    console.log(`[capture] ${decisionKey(src)}: rules found no decision score=${r.score}`);
    await dropIfStale(src, false);
  }
}

// ---- Shortlist: meaning (embeddings) + keywords, with a keyword-only fallback -----------------
async function shortlist(decs, workText, workId) {
  const corpus = new Corpus();
  decs.forEach((d) => corpus.addDoc(d.text));
  corpus.addDoc(workText);
  const ds = new DecisionStore(corpus);
  decs.forEach((d) => ds.add({ id: d.key, location: d.key, order: Date.parse(d.createdAt) || 0, text: d.text, context: '' }));
  const ranked = findConflicts(ds, { text: workText, order: Date.now(), location: `work:${workId}`, kind: 'comment' });
  const rankedIds = ranked.map((x) => x.decision.id);
  const allIds = decs.map((d) => d.key);

  try {
    const { vectors, made } = await ensureVectors(decs);
    const q = await embedQuery(workText);
    const sem = rankBySimilarity(q, vectors);
    const picked = [];
    for (const id of [...sem.slice(0, SEMANTIC_K).map((x) => x.key), ...rankedIds.slice(0, LEXICAL_K)]) {
      if (!picked.includes(id)) picked.push(id);
    }
    console.log(`[conflict] semantic: embedded ${made} new, top ${sem.slice(0, 3).map((x) => `${x.key.slice(4)}=${x.sim.toFixed(2)}`).join(' ')}`);
    return { ids: picked, ranked };
  } catch (e) {
    console.warn(`[conflict] embeddings unavailable (${String(e.message).slice(0, 120)}), using keyword shortlist`);
    const rest = allIds.filter((k) => !rankedIds.includes(k));
    return { ids: [...rankedIds, ...rest].slice(0, FALLBACK_K), ranked };
  }
}

// ---- Conflict check: shortlist earlier decisions -> LLM judge (rules as last resort) ------------
// commentId is a comment id, or "issue:<id>" when the work is a newly created ticket.
// ownKey is the work item's own decision key, so it is never checked against itself.
async function checkConflicts({ issueId, issueKey, summary, commentId, text, ownKey }) {
  if (text.length < 20) return;
  const decs = (await listDecisions(99)).filter((d) => d.key !== ownKey && d.status !== 'dismissed');
  if (!decs.length) {
    console.log('[conflict] no earlier decisions to check against');
    return;
  }

  const { ids: topIds, ranked } = await shortlist(decs, text, commentId);
  const byKey = new Map(decs.map((d) => [d.key, d]));
  console.log(`[conflict] shortlist: ${topIds.map((id) => (byKey.get(id).source || {}).issueKey || (byKey.get(id).source || {}).title || id).join(' | ')}`);

  const forJudge = new Map(
    topIds.map((id) => {
      const d = byKey.get(id);
      const t = clip(d.text, 500);
      return [id, { summary: t, rationale: '', quote: t, restricts: [], requires: [], status: 'active' }];
    })
  );
  const workText = `${summary ? `Issue: ${summary}\n` : ''}${text}`;

  const make = (id, f, origin, tier) => {
    const d = byKey.get(id);
    return {
      issueId, issueKey, commentId, origin, tier,
      decisionKey: id,
      decisionText: d.text,
      decisionIssueKey: (d.source && d.source.issueKey) || null,
      confidence: f.confidence,
      reason: f.reason,
      workEvidence: f.work_evidence || '',
      decisionEvidence: f.decision_evidence || '',
    };
  };

  try {
    const { findings } = await withTimeout(
      judgeConflicts([{ id: 'w', text: workText, candidates: topIds }], forJudge, { batchSize: 1 }),
      JUDGE_BUDGET_MS,
      'AI judge'
    );
    const list = findings.get('w') || [];
    for (const f of list) {
      const tier = f.strength === 'related' ? 'related' : 'conflict';
      const out = await saveAlert(make(f.decision_id, f, 'ai', tier));
      console.log(`[conflict] ${out.saved ? tier.toUpperCase() : 'already alerted'} ${out.key} conf=${f.confidence} | ${String(f.reason).slice(0, 100)}`);
    }
    if (!list.length) console.log(`[conflict] judge found no conflict (checked ${topIds.length} decisions)`);
  } catch (e) {
    // Both providers down or out of quota: keyword rules can only suggest a related decision, never a red alert.
    console.warn(`[conflict] AI judge unavailable (${String(e.message).slice(0, 80)}), using rules`);
    const best = ranked[0];
    if (best && best.tier === 'alert') {
      const out = await saveAlert(
        make(best.decision.id, { confidence: 0.5, reason: 'Possibly related decision found by keyword rules (AI judge unavailable).' }, 'rules', 'related')
      );
      console.log(`[conflict] rules RELATED ${out.saved ? 'saved' : 'already there'} ${out.key}`);
    }
  }
}

// ---- Removal: a deleted source must not keep raising alerts -----------------------------------
async function handleRemove(job) {
  if (job.what === 'comment') {
    await removeDecision(`dec:comment:${job.commentId}`);
    const n = await removeAlertsWhere((a) => String(a.commentId) === String(job.commentId));
    console.log(`[remove] comment ${job.commentId}: decision and vector removed, ${n} alerts it raised removed`);
  } else {
    const n = await removeDecision(`dec:page:${job.pageId}`);
    console.log(`[remove] page ${job.pageId}: decision and vector removed, ${n} alerts pointing at it removed`);
  }
}

// ---- Consumer: fetch text, capture decisions (AI first), check conflicts ----------------------
export async function onCapture(event) {
  const job = event.body || {};
  if (job.type === 'remove') {
    try {
      await handleRemove(job);
    } catch (e) {
      console.error(`[remove] failed for ${JSON.stringify(job)}: ${e.message}`);
      throw e;
    }
    return;
  }

  // A newly created ticket: capture a decision from its description, then check it against the register.
  if (job.type === 'issue') {
    try {
      const it = await fetchIssueFull(job.issueId);
      console.log(`[capture] new ticket ${it.key}: capturing and checking`);
      await captureText({ type: 'issue', issueId: job.issueId, issueKey: it.key }, it.text, 'issue');
      await checkConflicts({
        issueId: job.issueId, issueKey: it.key, summary: '', commentId: `issue:${job.issueId}`, text: it.text,
        ownKey: `dec:issue:${job.issueId}`,
      });
    } catch (e) {
      console.error(`[capture] failed for ${JSON.stringify(job)}: ${e.message}`);
      throw e;
    } finally {
      await clearChecking(String(job.issueId));
    }
    return;
  }

  const isComment = job.type === 'comment';
  try {
    const doc = isComment ? await fetchComment(job.issueId, job.commentId) : await fetchPage(job.pageId);
    const issue = isComment ? await fetchIssue(job.issueId) : null;
    const src = isComment
      ? { type: 'comment', issueId: job.issueId, commentId: job.commentId, issueKey: issue.key }
      : { type: 'page', pageId: job.pageId, title: doc.title };

    await captureText(src, doc.text, isComment ? 'comment' : 'page', doc.title);

    if (isComment) {
      await checkConflicts({
        issueId: job.issueId, issueKey: issue.key, summary: issue.summary, commentId: job.commentId, text: doc.text,
        ownKey: `dec:comment:${job.commentId}`,
      });
    }
  } catch (e) {
    console.error(`[capture] failed for ${JSON.stringify(job)}: ${e.message}`);
    throw e;
  } finally {
    if (isComment) await clearChecking(String(job.issueId));
  }
}