import api, { route } from '@forge/api';
import { removeDecision } from './decisions';

const H = { headers: { Accept: 'application/json' } };

function request(who, src) {
  if (src.type === 'page') return who.requestConfluence(route`/wiki/api/v2/pages/${src.pageId}`, H);
  if (src.type === 'comment') return who.requestJira(route`/rest/api/3/issue/${src.issueId}/comment/${src.commentId}`, H);
  return who.requestJira(route`/rest/api/3/issue/${src.issueId}?fields=summary`, H);
}

// 'ok' = the current user can open it, 'hidden' = exists but the user cannot, 'gone' = deleted. Fails closed.
export async function checkSource(src) {
  if (!src) return 'hidden';
  if (src.type === 'sample') return 'ok'; // built-in sample decisions have no restricted source
  try {
    const res = await request(api.asUser(), src);
    if (res.ok) return 'ok';
    if (res.status === 404) {
      const app = await request(api.asApp(), src);
      if (app.status === 404) return 'gone';
    }
    return 'hidden';
  } catch (e) {
    console.warn(`[access] check failed, hiding: ${String(e.message).slice(0, 100)}`);
    return 'hidden';
  }
}

export async function canView(src) {
  return (await checkSource(src)) === 'ok';
}

const srcId = (s) =>
  !s ? 'none' : s.type === 'page' ? `p:${s.pageId}` : s.type === 'comment' ? `c:${s.commentId}` : s.type === 'sample' ? `s:${s.id}` : `i:${s.issueId}`;

// Returns Map(key -> boolean). Each distinct source is checked once, 8 at a time.
// With prune: true, decisions whose source no longer exists are deleted (only for real decision keys).
export async function visibleMap(decs, { prune = false } = {}) {
  const bySource = new Map();
  for (const d of decs) {
    const id = srcId(d.source);
    if (!bySource.has(id)) bySource.set(id, d.source);
  }
  const ids = [...bySource.keys()];
  const state = new Map();
  for (let i = 0; i < ids.length; i += 8) {
    const batch = ids.slice(i, i + 8);
    const res = await Promise.all(batch.map((id) => checkSource(bySource.get(id))));
    batch.forEach((id, n) => state.set(id, res[n]));
  }
  if (prune) {
    for (const d of decs) {
      if (state.get(srcId(d.source)) === 'gone' && String(d.key).startsWith('dec:')) {
        await removeDecision(d.key);
        console.log(`[prune] ${d.key}: source no longer exists, decision removed`);
      }
    }
  }
  return new Map(decs.map((d) => [d.key, state.get(srcId(d.source)) === 'ok']));
}