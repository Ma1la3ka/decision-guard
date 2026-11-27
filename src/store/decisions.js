import { kvs, WhereConditions } from '@forge/kvs';
import { createHash } from 'crypto';
import { removeAlertsWhere } from './alerts';

const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

export function decisionKey(src) {
  if (src.type === 'comment') return `dec:comment:${src.commentId}`;
  if (src.type === 'issue') return `dec:issue:${src.issueId}`;
  if (src.type === 'sample') return `dec:sample:${src.id}`;
  return `dec:page:${src.pageId}`;
}

export async function saveDecision(src, found) {
  const key = decisionKey(src);
  const textHash = hash(found.text);
  const existing = await kvs.get(key);
  if (existing && existing.textHash === textHash) return { saved: false, key, reason: 'duplicate' };

  const now = new Date().toISOString();
  const rec = {
    key,
    source: src,
    text: found.text,
    textHash,
    score: found.score,
    reasons: found.reasons,
    origin: found.origin || 'rules',
    status: existing ? existing.status : 'suggested', // never overwrite a human's confirmation
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
  };
  await kvs.set(key, rec);
  return { saved: true, key, updated: Boolean(existing) };
}

// Removes a decision, its vector, and every alert that points at it.
export async function removeDecision(key) {
  await kvs.delete(key);
  try { await kvs.delete(`vec:${key}`); } catch (e) { /* vector may not exist */ }
  return removeAlertsWhere((a) => a.decisionKey === key);
}

export async function listDecisions(limit = 50) {
  const res = await kvs.query().where('key', WhereConditions.beginsWith('dec:')).limit(limit).getMany();
  return res.results.map((r) => r.value);
}

// All decisions, page by page (storage returns at most 99 per page).
export async function listAllDecisions(max = 1000) {
  const out = [];
  let cursor;
  while (out.length < max) {
    let q = kvs.query().where('key', WhereConditions.beginsWith('dec:')).limit(99);
    if (cursor) q = q.cursor(cursor);
    const res = await q.getMany();
    out.push(...res.results.map((r) => r.value));
    cursor = res.nextCursor;
    if (!cursor || !res.results.length) break;
  }
  return out;
}

const STATUSES = ['suggested', 'confirmed', 'dismissed'];

export async function setStatus(key, status) {
  if (!STATUSES.includes(status) || !String(key).startsWith('dec:')) throw new Error('bad request');
  const rec = await kvs.get(key);
  if (!rec) throw new Error('decision not found');
  rec.status = status;
  rec.updatedAt = new Date().toISOString();
  await kvs.set(key, rec);
  return rec;
}