import { kvs, WhereConditions } from '@forge/kvs';

export const alertKey = (issueId, decisionKey) => `alert:${issueId}:${String(decisionKey).replace(/^dec:/, '')}`;

// One alert per issue + decision: a second event for the same pair changes nothing.
export async function saveAlert(a) {
  const key = alertKey(a.issueId, a.decisionKey);
  if (await kvs.get(key)) return { saved: false, key };
  await kvs.set(key, { ...a, key, status: 'open', createdAt: new Date().toISOString() });
  return { saved: true, key };
}

// Scan all alert keys (max 99 per page) and filter by issue in code, like decisions.
export async function listAlerts(issueId, limit = 99) {
  const res = await kvs.query().where('key', WhereConditions.beginsWith('alert:')).limit(limit).getMany();
  const id = String(issueId);
  return res.results.map((r) => r.value).filter((v) => v && String(v.issueId) === id);
}

// Every alert, page by page.
export async function listAllAlerts(max = 1000) {
  const out = [];
  let cursor;
  while (out.length < max) {
    let q = kvs.query().where('key', WhereConditions.beginsWith('alert:')).limit(99);
    if (cursor) q = q.cursor(cursor);
    const res = await q.getMany();
    out.push(...res.results.map((r) => r.value));
    cursor = res.nextCursor;
    if (!cursor || !res.results.length) break;
  }
  return out;
}

// Delete every alert matching pred(alert). Returns how many were removed.
export async function removeAlertsWhere(pred) {
  const all = await listAllAlerts();
  let n = 0;
  for (const a of all) {
    if (a && a.key && pred(a)) {
      await kvs.delete(a.key);
      n++;
    }
  }
  return n;
}

const STATUSES = ['open', 'accepted', 'dismissed'];

export async function setAlertStatus(key, status) {
  if (!STATUSES.includes(status) || !String(key).startsWith('alert:')) throw new Error('bad request');
  const rec = await kvs.get(key);
  if (!rec) throw new Error('alert not found');
  rec.status = status;
  rec.updatedAt = new Date().toISOString();
  await kvs.set(key, rec);
  return rec;
}