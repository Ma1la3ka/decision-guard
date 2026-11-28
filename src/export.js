import { listAllDecisions } from './store/decisions';
import { listAllAlerts } from './store/alerts';

const reply = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': ['application/json'] },
  body: JSON.stringify(body),
});

// TEST RUN ONLY: returns all decisions and alerts. Requires ?key=<EXPORT_KEY>. Remove after the holdout run.
export async function onExport(request) {
  const secret = String(process.env.EXPORT_KEY || '').trim();
  const qp = (request && request.queryParameters && request.queryParameters.key) || [];
  const given = String(Array.isArray(qp) ? qp[0] : qp || '').trim();
  if (!secret || given !== secret) {
    // Lengths only, never the values: tells us whether the variable is missing or mismatched.
    return reply(403, { error: 'forbidden', variableSet: Boolean(secret), storedLength: secret.length, givenLength: given.length });
  }

  const decisions = (await listAllDecisions()).map((d) => ({
    key: d.key, source: d.source, status: d.status, origin: d.origin, text: d.text,
  }));
  const alerts = (await listAllAlerts()).map((a) => ({
    key: a.key, issueKey: a.issueKey, commentId: a.commentId, decisionKey: a.decisionKey,
    confidence: a.confidence, origin: a.origin, reason: a.reason, status: a.status,
  }));
  return reply(200, { exportedAt: new Date().toISOString(), decisions, alerts });
}