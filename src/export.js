import api, { route } from '@forge/api';
import { Queue } from '@forge/events';
import { kvs } from '@forge/kvs';
import { listAllDecisions } from './store/decisions';
import { listAllAlerts } from './store/alerts';

const queue = new Queue({ key: 'capture-queue' });

const reply = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': ['application/json'] },
  body: JSON.stringify(body),
});

const param = (request, name) => {
  const v = (request && request.queryParameters && request.queryParameters[name]) || [];
  return String(Array.isArray(v) ? v[0] : v || '').trim();
};

// TEST RUN ONLY. Requires ?key=<EXPORT_KEY>.
//   (default)                  returns all decisions and alerts (each alert has a tier)
//   &tier=conflict             returns only red alerts (older alerts without a tier count as red)
//   &clearalerts=1             deletes every alert (decisions stay)
//   &replay=1&keys=A-1,A-2&comments=A-1:10001,A-2:10002
//                              re-queues those tickets and comments exactly like new ones (same code path)
// Remove after the evaluation.
export async function onExport(request) {
  const secret = String(process.env.EXPORT_KEY || '').trim();
  const given = param(request, 'key');
  if (!secret || given !== secret) {
    return reply(403, { error: 'forbidden', variableSet: Boolean(secret), storedLength: secret.length, givenLength: given.length });
  }

  if (param(request, 'clearalerts') === '1') {
    const all = await listAllAlerts();
    let n = 0;
    for (const a of all) {
      if (a && a.key) { await kvs.delete(a.key); n++; }
    }
    return reply(200, { cleared: n });
  }

  if (param(request, 'replay') === '1') {
    const ticketKeys = param(request, 'keys').split(',').map((k) => k.trim()).filter(Boolean);
    const comments = param(request, 'comments').split(',').map((c) => c.trim()).filter(Boolean).map((c) => {
      const i = c.lastIndexOf(':');
      return { issueKey: c.slice(0, i), commentId: c.slice(i + 1) };
    });

    // Resolve each distinct issue key to its numeric id, 10 at a time.
    const wanted = [...new Set([...ticketKeys, ...comments.map((c) => c.issueKey)])];
    const idOf = new Map();
    const missing = [];
    for (let i = 0; i < wanted.length; i += 10) {
      await Promise.all(
        wanted.slice(i, i + 10).map(async (key) => {
          const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=summary`);
          if (!res.ok) { missing.push(key); return; }
          idOf.set(key, String((await res.json()).id));
        })
      );
    }

    const jobs = [
      ...ticketKeys.filter((k) => idOf.has(k)).map((k) => ({ type: 'issue', issueId: idOf.get(k) })),
      ...comments.filter((c) => idOf.has(c.issueKey)).map((c) => ({ type: 'comment', issueId: idOf.get(c.issueKey), commentId: c.commentId })),
    ];
    // 6 seconds apart so the AI rate limit is respected (the queue allows at most about 900s of delay)
    const events = jobs.map((body, n) => ({ body, delayInSeconds: Math.min(n * 6, 890) }));
    for (let i = 0; i < events.length; i += 50) await queue.push(events.slice(i, i + 50));
    return reply(200, { queued: events.length, missing, estimatedMinutes: Math.ceil((events.length * 6) / 60) });
  }

  const onlyRed = param(request, 'tier') === 'conflict';
  const decisions = (await listAllDecisions()).map((d) => ({
    key: d.key, source: d.source, status: d.status, origin: d.origin, text: d.text,
  }));
  const alerts = (await listAllAlerts())
    .filter((a) => !onlyRed || (a.tier || 'conflict') === 'conflict')
    .map((a) => ({
      key: a.key, issueKey: a.issueKey, commentId: a.commentId, decisionKey: a.decisionKey,
      confidence: a.confidence, origin: a.origin, tier: a.tier || 'conflict', reason: a.reason, status: a.status,
    }));
  return reply(200, { exportedAt: new Date().toISOString(), decisions, alerts });
}