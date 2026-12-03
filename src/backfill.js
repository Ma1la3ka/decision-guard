import api, { route } from '@forge/api';
import { Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import { flattenAdf } from './engine/adf';
import { analyseText, DEFAULT_THRESHOLD } from './engine/detector';
import { extractDecisions } from './engine/llm/tasks';
import { setStore, configure, stats as llmStats } from './engine/llm/client';
import { kvsStore } from './store/llmstore';
import { saveDecision } from './store/decisions';

// This function runs on its own, so it sets up the LLM client itself.
setStore(kvsStore);
configure({ retryBaseMs: 3000, lastTries: 3, requestTimeoutMs: 25000 });

const queue = new Queue({ key: 'backfill-queue' });
const captureQueue = new Queue({ key: 'capture-queue' });
const STATUS_KEY = 'backfill:status';
const PER_JOB = 10;
const LLM_CAP = 120; // max real API calls per scan (cached answers are free)
const RECHECK_CAP = Math.min(Number(process.env.LLM_RECHECK_CAP) || 50, 50); // newest tickets re-checked after a scan
const RECHECK_SPACING_S = 12; // seconds between re-checks, so the free-tier rate limit is respected
const JQL = 'created >= "2000-01-01" ORDER BY created ASC';
const JQL_NEWEST = 'created >= "2000-01-01" ORDER BY created DESC';

// Text not worth an AI call: very short, or a bare acknowledgement.
const TRIVIAL = /^(ok|okay|thanks|thank you|thx|noted|done|lgtm|\+1|sounds good|agreed|yes|yep|no|ack|will do|got it)\b[\s.!,]*$/i;
const stripName = (s) => String(s || '').replace(/^\s*\[[^\]]{1,40}\]\s*/, '').trim();
const isTrivial = (t) => {
  const s = stripName(t);
  return s.length < 25 || TRIVIAL.test(s);
};

export async function getBackfillStatus() {
  return (await kvs.get(STATUS_KEY)) || { state: 'idle' };
}

async function patchStatus(fn) {
  const cur = (await kvs.get(STATUS_KEY)) || {};
  // A successful update clears an old error (a retry may have recovered); the catch block sets a new one.
  const next = { ...cur, error: null, ...fn(cur), updatedAt: new Date().toISOString() };
  await kvs.set(STATUS_KEY, next);
  return next;
}

export async function startBackfill() {
  const cur = await kvs.get(STATUS_KEY);
  if (cur && cur.state === 'running' && Date.now() - Date.parse(cur.updatedAt) < 10 * 60 * 1000) return cur;
  const now = new Date().toISOString();
  const s = { state: 'running', issues: 0, comments: 0, pages: 0, decisions: 0, ai: 0, llmCalls: 0, rechecks: 0, startedAt: now, updatedAt: now };
  await kvs.set(STATUS_KEY, s);
  await queue.push({ body: { kind: 'issues', token: null } });
  return s;
}

// Runs once when the app is installed on a site (if Forge delivers the install event).
export async function onInstall() {
  console.log('[install] app installed: starting the first scan');
  await startBackfill();
}

// AI first: every non-trivial text becomes a unit for the extractor.
// `text` is what the rules would read (no page title); `aiText` (optional) is what the AI sees instead.
function collect(text, src, uid, kind, units, aiText) {
  if (isTrivial(text)) return;
  units.push({ id: uid, text: aiText || text, rulesText: text, kind, src });
}

// Rules fallback, used only when the AI could not run. Ticket descriptions are never saved by rules.
async function rulesFallback(units) {
  let saved = 0;
  for (const u of units) {
    if (u.kind === 'issue') continue;
    const r = analyseText(u.rulesText);
    if (r.score < DEFAULT_THRESHOLD) continue;
    const out = await saveDecision(u.src, { text: String(r.best), score: r.score, reasons: r.reasons, origin: 'rules' });
    if (out.saved) saved++;
  }
  return saved;
}

// LLM extraction. Never throws: if the AI is capped or unavailable, the rules take over for this batch.
async function aiPass(units) {
  if (!units.length) return { saved: 0, calls: 0, rules: 0 };
  const st = (await kvs.get(STATUS_KEY)) || {};
  if ((st.llmCalls || 0) >= LLM_CAP) {
    console.log('[backfill] AI call cap reached, using rules for this batch');
    return { saved: 0, calls: 0, rules: await rulesFallback(units) };
  }
  const before = llmStats.calls;
  let saved = 0;
  try {
    const { decisions } = await extractDecisions(units, { batchSize: 25, minConfidence: 0.6, arbiter: true });
    for (const u of units) {
      const team = (decisions.get(u.id) || []).find((d) => d.kind === 'team_decision');
      if (!team) continue;
      const text = `${team.summary}${team.rationale ? ' ' + team.rationale : ''}`.trim();
      const out = await saveDecision(u.src, { text, score: team.confidence, reasons: ['AI extracted'], origin: 'ai' });
      if (out.saved) saved++;
    }
    return { saved, calls: llmStats.calls - before, rules: 0 };
  } catch (e) {
    console.warn(`[backfill] AI extraction unavailable (${String(e.message).slice(0, 100)}), using rules for this batch`);
    return { saved, calls: llmStats.calls - before, rules: await rulesFallback(units) };
  }
}

async function issuesJob(token) {
  const res = token
    ? await api.asApp().requestJira(route`/rest/api/3/search/jql?jql=${JQL}&fields=summary,description&maxResults=${PER_JOB}&nextPageToken=${token}`)
    : await api.asApp().requestJira(route`/rest/api/3/search/jql?jql=${JQL}&fields=summary,description&maxResults=${PER_JOB}`);
  if (!res.ok) throw new Error(`Jira search ${res.status}`);
  const data = await res.json();

  let comments = 0;
  const units = [];
  for (const issue of data.issues || []) {
    const id = String(issue.id);
    const summary = (issue.fields && issue.fields.summary) || '';
    const desc = flattenAdf(issue.fields && issue.fields.description);
    if (desc) collect(`${summary}\n${desc}`, { type: 'issue', issueId: id, issueKey: issue.key }, `i:${id}`, 'issue', units);
    const cr = await api.asApp().requestJira(route`/rest/api/3/issue/${issue.id}/comment?maxResults=100`);
    if (!cr.ok) throw new Error(`Jira comments ${cr.status} for ${issue.key}`);
    const cd = await cr.json();
    for (const c of cd.comments || []) {
      comments++;
      collect(flattenAdf(c.body), { type: 'comment', issueId: id, commentId: String(c.id), issueKey: issue.key }, `c:${c.id}`, 'comment', units);
    }
  }

  const ai = await aiPass(units);
  const n = (data.issues || []).length;
  const st = await patchStatus((s) => ({
    issues: (s.issues || 0) + n,
    comments: (s.comments || 0) + comments,
    decisions: (s.decisions || 0) + ai.saved + ai.rules,
    ai: (s.ai || 0) + ai.saved,
    llmCalls: (s.llmCalls || 0) + ai.calls,
  }));
  console.log(`[backfill] issues batch: ${n} issues, ${comments} comments, AI ${ai.saved} + rules ${ai.rules} new decisions (${units.length} sent to AI), AI calls so far ${st.llmCalls}`);

  if (data.nextPageToken && n > 0) await queue.push({ body: { kind: 'issues', token: data.nextPageToken } });
  else await queue.push({ body: { kind: 'pages', cursor: null } });
}

async function pagesJob(cursor) {
  const res = cursor
    ? await api.asApp().requestConfluence(route`/wiki/api/v2/pages?limit=${PER_JOB}&body-format=atlas_doc_format&cursor=${cursor}`)
    : await api.asApp().requestConfluence(route`/wiki/api/v2/pages?limit=${PER_JOB}&body-format=atlas_doc_format`);
  if (!res.ok) throw new Error(`Confluence pages ${res.status}`);
  const data = await res.json();

  const units = [];
  const results = data.results || [];
  for (const p of results) {
    const value = p.body && p.body.atlas_doc_format && p.body.atlas_doc_format.value;
    const body = flattenAdf(value);
    collect(body, { type: 'page', pageId: String(p.id), title: p.title || '' }, `p:${p.id}`, 'page', units, `${p.title || ''}\n${body}`);
  }
  const ai = await aiPass(units);
  const st = await patchStatus((s) => ({
    pages: (s.pages || 0) + results.length,
    decisions: (s.decisions || 0) + ai.saved + ai.rules,
    ai: (s.ai || 0) + ai.saved,
    llmCalls: (s.llmCalls || 0) + ai.calls,
  }));
  console.log(`[backfill] pages batch: ${results.length} pages, AI ${ai.saved} + rules ${ai.rules} new decisions, AI calls so far ${st.llmCalls}`);

  const next = data._links && data._links.next;
  const m = next && /[?&]cursor=([^&]+)/.exec(next);
  if (m && results.length) await queue.push({ body: { kind: 'pages', cursor: decodeURIComponent(m[1]) } });
  else await queue.push({ body: { kind: 'recheck' } }); // all decisions are in: now re-check the tickets against them
}

// Re-check the newest tickets against the decisions the scan just found. Each one goes through the same
// job a newly created ticket creates, spaced out so the AI rate limit is respected.
async function recheckJob() {
  const res = await api.asApp().requestJira(route`/rest/api/3/search/jql?jql=${JQL_NEWEST}&fields=summary&maxResults=${RECHECK_CAP}`);
  if (!res.ok) throw new Error(`Jira search ${res.status}`);
  const data = await res.json();
  const events = (data.issues || []).map((i, n) => ({
    body: { type: 'issue', issueId: String(i.id) },
    delayInSeconds: Math.min(n * RECHECK_SPACING_S, 890),
  }));
  if (events.length) await captureQueue.push(events);
  const done = await patchStatus(() => ({ state: 'done', rechecks: events.length, finishedAt: new Date().toISOString() }));
  console.log(`[backfill] DONE: ${done.issues} issues, ${done.comments} comments, ${done.pages} pages, ${done.decisions} decisions (${done.ai} by AI), ${done.llmCalls} AI calls; ${events.length} tickets queued for re-check (about ${Math.ceil((events.length * RECHECK_SPACING_S) / 60)} min)`);
}

export async function onBackfill(event) {
  const job = event.body || {};
  try {
    if (job.kind === 'recheck') await recheckJob();
    else if (job.kind === 'pages') await pagesJob(job.cursor);
    else await issuesJob(job.token);
  } catch (e) {
    console.error(`[backfill] failed ${JSON.stringify(job)}: ${e.message}`);
    const notReady = /Confluence pages 403/.test(e.message);
    await patchStatus(() => ({ state: 'error', error: notReady ? 'Confluence is not ready yet on this new site; retrying automatically.' : String(e.message).slice(0, 200) }));
    throw e; // Forge retries; saved decisions are not duplicated and AI answers are cached
  }
}