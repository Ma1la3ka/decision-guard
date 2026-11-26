import api, { route } from '@forge/api';
import { Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import { flattenAdf } from './engine/adf';
import { analyseText, DEFAULT_THRESHOLD, BORDER } from './engine/detector';
import { extractDecisions } from './engine/llm/tasks';
import { setStore, configure, stats as llmStats } from './engine/llm/client';
import { kvsStore } from './store/llmstore';
import { saveDecision } from './store/decisions';

// This function runs on its own, so it sets up the LLM client itself.
setStore(kvsStore);
configure({ retryBaseMs: 3000, lastTries: 3, requestTimeoutMs: 25000 });

const queue = new Queue({ key: 'backfill-queue' });
const STATUS_KEY = 'backfill:status';
const PER_JOB = 10;
const LLM_CAP = 60; // max real API calls per scan (cached answers are free)
const MIN_DESC = 40; // descriptions shorter than this are not worth an AI call
const JQL = 'created >= "2000-01-01" ORDER BY created ASC';

export async function getBackfillStatus() {
  return (await kvs.get(STATUS_KEY)) || { state: 'idle' };
}

async function patchStatus(fn) {
  const cur = (await kvs.get(STATUS_KEY)) || {};
  const next = { ...cur, ...fn(cur), updatedAt: new Date().toISOString() };
  await kvs.set(STATUS_KEY, next);
  return next;
}

export async function startBackfill() {
  const cur = await kvs.get(STATUS_KEY);
  if (cur && cur.state === 'running' && Date.now() - Date.parse(cur.updatedAt) < 10 * 60 * 1000) return cur;
  const now = new Date().toISOString();
  const s = { state: 'running', issues: 0, comments: 0, pages: 0, decisions: 0, ai: 0, llmCalls: 0, startedAt: now, updatedAt: now };
  await kvs.set(STATUS_KEY, s);
  await queue.push({ body: { kind: 'issues', token: null } });
  return s;
}

// Rules first, on `text` (no page title, so evidence is clean).
//  - comments/pages scoring >= threshold are saved at once
//  - ticket descriptions are never saved by rules (they mostly request work): they always go to the AI
//  - other borderline texts go to the AI
// `aiText` (optional) is what the AI sees instead of `text` (e.g. page title + body).
async function triage(text, src, uid, kind, units, aiText) {
  const r = analyseText(text);
  if (kind === 'issue') {
    if (String(text).length >= MIN_DESC) units.push({ id: uid, text, kind, src });
    return 0;
  }
  if (r.score >= DEFAULT_THRESHOLD) {
    const out = await saveDecision(src, { text: String(r.best), score: r.score, reasons: r.reasons, origin: 'rules' });
    return out.saved ? 1 : 0;
  }
  if (r.score >= BORDER) units.push({ id: uid, text: aiText || text, kind, src });
  return 0;
}

// LLM extraction. Never throws: failure just means those texts are skipped.
async function aiPass(units) {
  if (!units.length) return { saved: 0, calls: 0 };
  const st = (await kvs.get(STATUS_KEY)) || {};
  if ((st.llmCalls || 0) >= LLM_CAP) {
    console.log('[backfill] AI call cap reached, skipping AI texts');
    return { saved: 0, calls: 0 };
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
  } catch (e) {
    console.warn(`[backfill] AI extraction skipped: ${String(e.message).slice(0, 100)}`);
  }
  return { saved, calls: llmStats.calls - before };
}

async function issuesJob(token) {
  const res = token
    ? await api.asApp().requestJira(route`/rest/api/3/search/jql?jql=${JQL}&fields=summary,description&maxResults=${PER_JOB}&nextPageToken=${token}`)
    : await api.asApp().requestJira(route`/rest/api/3/search/jql?jql=${JQL}&fields=summary,description&maxResults=${PER_JOB}`);
  if (!res.ok) throw new Error(`Jira search ${res.status}`);
  const data = await res.json();

  let comments = 0;
  let rules = 0;
  const units = [];
  for (const issue of data.issues || []) {
    const id = String(issue.id);
    const summary = (issue.fields && issue.fields.summary) || '';
    const desc = flattenAdf(issue.fields && issue.fields.description);
    if (desc) {
      rules += await triage(`${summary}\n${desc}`, { type: 'issue', issueId: id, issueKey: issue.key }, `i:${id}`, 'issue', units);
    }
    const cr = await api.asApp().requestJira(route`/rest/api/3/issue/${issue.id}/comment?maxResults=100`);
    if (!cr.ok) throw new Error(`Jira comments ${cr.status} for ${issue.key}`);
    const cd = await cr.json();
    for (const c of cd.comments || []) {
      comments++;
      rules += await triage(
        flattenAdf(c.body),
        { type: 'comment', issueId: id, commentId: String(c.id), issueKey: issue.key },
        `c:${c.id}`,
        'comment',
        units
      );
    }
  }

  const ai = await aiPass(units);
  const n = (data.issues || []).length;
  const st = await patchStatus((s) => ({
    issues: (s.issues || 0) + n,
    comments: (s.comments || 0) + comments,
    decisions: (s.decisions || 0) + rules + ai.saved,
    ai: (s.ai || 0) + ai.saved,
    llmCalls: (s.llmCalls || 0) + ai.calls,
  }));
  console.log(`[backfill] issues batch: ${n} issues, ${comments} comments, rules ${rules} + AI ${ai.saved} new decisions (${units.length} sent to AI), AI calls so far ${st.llmCalls}`);

  if (data.nextPageToken && n > 0) await queue.push({ body: { kind: 'issues', token: data.nextPageToken } });
  else await queue.push({ body: { kind: 'pages', cursor: null } });
}

async function pagesJob(cursor) {
  const res = cursor
    ? await api.asApp().requestConfluence(route`/wiki/api/v2/pages?limit=${PER_JOB}&body-format=atlas_doc_format&cursor=${cursor}`)
    : await api.asApp().requestConfluence(route`/wiki/api/v2/pages?limit=${PER_JOB}&body-format=atlas_doc_format`);
  if (!res.ok) throw new Error(`Confluence pages ${res.status}`);
  const data = await res.json();

  let rules = 0;
  const units = [];
  const results = data.results || [];
  for (const p of results) {
    const value = p.body && p.body.atlas_doc_format && p.body.atlas_doc_format.value;
    const body = flattenAdf(value);
    rules += await triage(
      body, // rules read the body only
      { type: 'page', pageId: String(p.id), title: p.title || '' },
      `p:${p.id}`,
      'page',
      units,
      `${p.title || ''}\n${body}` // the AI also sees the title
    );
  }
  const ai = await aiPass(units);
  const st = await patchStatus((s) => ({
    pages: (s.pages || 0) + results.length,
    decisions: (s.decisions || 0) + rules + ai.saved,
    ai: (s.ai || 0) + ai.saved,
    llmCalls: (s.llmCalls || 0) + ai.calls,
  }));
  console.log(`[backfill] pages batch: ${results.length} pages, rules ${rules} + AI ${ai.saved} new decisions, AI calls so far ${st.llmCalls}`);

  const next = data._links && data._links.next;
  const m = next && /[?&]cursor=([^&]+)/.exec(next);
  if (m && results.length) {
    await queue.push({ body: { kind: 'pages', cursor: decodeURIComponent(m[1]) } });
  } else {
    const done = await patchStatus(() => ({ state: 'done', finishedAt: new Date().toISOString() }));
    console.log(`[backfill] DONE: ${done.issues} issues, ${done.comments} comments, ${done.pages} pages, ${done.decisions} decisions (${done.ai} by AI), ${done.llmCalls} AI calls`);
  }
}

export async function onBackfill(event) {
  const job = event.body || {};
  try {
    if (job.kind === 'pages') await pagesJob(job.cursor);
    else await issuesJob(job.token);
  } catch (e) {
    console.error(`[backfill] failed ${JSON.stringify(job)}: ${e.message}`);
    await patchStatus(() => ({ state: 'error', error: String(e.message).slice(0, 200) }));
    throw e; // Forge retries; saved decisions are not duplicated and AI answers are cached
  }
}