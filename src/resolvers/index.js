import Resolver from '@forge/resolver';
import { kvs } from '@forge/kvs';
import { listDecisions, listAllDecisions, setStatus, removeDecision } from '../store/decisions';
import { listAlerts, setAlertStatus } from '../store/alerts';
import { startBackfill, getBackfillStatus } from '../backfill';
import { canView, visibleMap } from '../store/access';
import { totalUsage, dailyCap } from '../store/llmstore';
import { loadSample, clearSample } from '../store/sample';

const resolver = new Resolver();

resolver.define('getDecisions', async ({ context }) => {
  const issueId = String(context.extension.issue.id);
  const all = (await listDecisions(99)).filter((d) => d.source && d.source.issueId === issueId);
  const vis = await visibleMap(all, { prune: true });
  return all
    .filter((d) => vis.get(d.key))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((d) => ({ key: d.key, text: d.text, status: d.status, score: d.score, createdAt: d.createdAt }));
});

// Every decision the current user is allowed to see, for the register page.
resolver.define('getRegister', async () => {
  const all = await listAllDecisions();
  const vis = await visibleMap(all, { prune: true });
  const order = { suggested: 0, confirmed: 1, dismissed: 2 };
  return all
    .filter((d) => vis.get(d.key))
    .sort((a, b) => (order[a.status] - order[b.status]) || String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((d) => {
      const s = d.source || {};
      const where =
        s.type === 'sample' ? 'Sample decision'
        : s.type === 'page' ? `Page: ${s.title || s.pageId}`
        : `${s.issueKey || 'Issue'} ${s.type === 'issue' ? '(description)' : '(comment)'}`;
      return { key: d.key, text: d.text, status: d.status, origin: d.origin || 'rules', where, createdAt: d.createdAt };
    });
});

resolver.define('setStatus', async ({ payload }) => {
  const rec = await kvs.get(String(payload.key));
  if (!rec || !(await canView(rec.source))) throw new Error('decision not found');
  const out = await setStatus(payload.key, payload.status);
  return { key: out.key, status: out.status };
});

// Alerts stay visible, but the decision text is hidden from people who cannot open its source.
resolver.define('getAlerts', async ({ context }) => {
  const issueId = String(context.extension.issue.id);
  const all = await listAlerts(issueId);
  const decs = [];
  for (const a of all) {
    const d = await kvs.get(a.decisionKey);
    decs.push({ key: a.key, source: d && d.source });
  }
  const vis = await visibleMap(decs);
  return all
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .map((a) => {
      const base = {
        key: a.key, status: a.status, origin: a.origin, tier: a.tier || 'conflict', // older alerts were all red
        confidence: a.confidence, workEvidence: a.workEvidence,
      };
      if (vis.get(a.key)) {
        return { ...base, reason: a.reason, decisionEvidence: a.decisionEvidence, decisionText: a.decisionText, decisionIssueKey: a.decisionIssueKey };
      }
      return {
        ...base,
        reason: 'This comment may conflict with a team decision recorded in a source you do not have access to. Ask a teammate who does.',
        decisionEvidence: '',
        decisionText: 'Hidden: you do not have access to the source of this decision.',
        decisionIssueKey: null,
      };
    });
});

resolver.define('setAlertStatus', async ({ payload }) => {
  const rec = await setAlertStatus(payload.key, payload.status);
  return { key: rec.key, status: rec.status };
});

// True while a comment on this issue is being checked (a marker older than 90s is treated as stale).
resolver.define('getChecking', async ({ context }) => {
  const issueId = String(context.extension.issue.id);
  const m = await kvs.get(`checking:${issueId}`);
  return Boolean(m && Date.now() - m.t < 90000);
});

// "AI on" or "Rules mode", so users know which engine is judging.
resolver.define('getAiStatus', async () => {
  const used = await totalUsage();
  const cap = dailyCap();
  if (!process.env.GEMINI_API_KEY && !process.env.GROQ_API_KEY) return { mode: 'rules', text: 'Rules mode: no AI key is configured.' };
  if (used >= cap) return { mode: 'rules', text: `Rules mode: the daily AI limit was reached (${used}/${cap}). It resets at midnight UTC.` };
  return { mode: 'ai', text: `AI on: ${used}/${cap} AI calls used today.` };
});

resolver.define('loadSample', async () => loadSample());
resolver.define('clearSample', async () => clearSample());

// TEST RESET ONLY: deletes every decision with its vector and alerts. Remove before submission.
resolver.define('clearAll', async () => {
  const all = await listAllDecisions();
  for (const d of all) await removeDecision(d.key);
  return { removed: all.length };
});

resolver.define('startBackfill', async () => startBackfill());

// First load on a site where the scan has never run: start it, so the app fills itself.
resolver.define('getBackfill', async () => {
  const s = await getBackfillStatus();
  if (s.state === 'idle') return startBackfill();
  return s;
});

export const handler = resolver.getDefinitions();