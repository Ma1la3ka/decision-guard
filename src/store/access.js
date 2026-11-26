import api, { route } from '@forge/api';

// Can the CURRENT user open the place a decision came from? Fails closed on any error.
export async function canView(src) {
  if (!src) return false;
  try {
    let res;
    if (src.type === 'page') {
      res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${src.pageId}`, { headers: { Accept: 'application/json' } });
    } else if (src.type === 'comment') {
      res = await api.asUser().requestJira(route`/rest/api/3/issue/${src.issueId}/comment/${src.commentId}`, { headers: { Accept: 'application/json' } });
    } else {
      res = await api.asUser().requestJira(route`/rest/api/3/issue/${src.issueId}?fields=summary`, { headers: { Accept: 'application/json' } });
    }
    if (!res.ok) console.log(`[access] hidden (${res.status}) ${src.type}`);
    return res.ok;
  } catch (e) {
    console.warn(`[access] check failed, hiding: ${String(e.message).slice(0, 100)}`);
    return false;
  }
}

const srcId = (s) => (!s ? 'none' : s.type === 'page' ? `p:${s.pageId}` : s.type === 'comment' ? `c:${s.commentId}` : `i:${s.issueId}`);

// Returns Map(decisionKey -> boolean). Each distinct source is checked once, 8 at a time.
export async function visibleMap(decs) {
  const bySource = new Map();
  for (const d of decs) {
    const id = srcId(d.source);
    if (!bySource.has(id)) bySource.set(id, d.source);
  }
  const ids = [...bySource.keys()];
  const ok = new Map();
  for (let i = 0; i < ids.length; i += 8) {
    const batch = ids.slice(i, i + 8);
    const res = await Promise.all(batch.map((id) => canView(bySource.get(id))));
    batch.forEach((id, n) => ok.set(id, res[n]));
  }
  return new Map(decs.map((d) => [d.key, ok.get(srcId(d.source)) === true]));
}