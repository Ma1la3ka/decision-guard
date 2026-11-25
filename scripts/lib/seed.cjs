// Shared loader: builds the chronological timeline + ground truth from a seed folder.
const fs = require('fs');
const path = require('path');

const arr = (v) => (v == null ? [] : Array.isArray(v) ? v.flat(Infinity) : [v]);
const short = (s, n = 110) => String(s).replace(/\s+/g, ' ').slice(0, n);

function loadSeed(dirName) {
  const dir = path.join(__dirname, '..', '..', dirName || 'seed');
  const files = fs.readdirSync(dir);
  const readJson = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const listOf = (d, k) => (Array.isArray(d) ? d : d[k] || []);
  const issues = files.filter((f) => /issues\.json$/.test(f)).flatMap((f) => listOf(readJson(f), 'issues'));
  const pageFile = files.find((f) => /confluence-pages\.json$/.test(f));
  const pages = pageFile ? listOf(readJson(pageFile), 'pages') : [];
  const gt = readJson(files.find((f) => /ground-truth\.json$/.test(f)));

  const items = [
    ...issues.map((i) => ({ kind: 'issue', order: i.createdOrder ?? 0, issue: i })),
    ...pages.map((p) => ({ kind: 'page', order: p.createdOrder ?? 0, page: p })),
  ].sort((a, b) => a.order - b.order);

  const timeline = [];
  for (const it of items) {
    if (it.kind === 'issue') {
      const i = it.issue;
      const ctx = `${i.summary} ${(i.labels || []).join(' ')}`;
      timeline.push({ kind: 'issue', id: i.seedId, order: it.order, text: `${i.summary}\n${i.description || ''}`, context: ctx, prev: '' });
      let prev = `${i.summary}\n${i.description || ''}`;
      (i.comments || []).forEach((c, idx) => {
        timeline.push({ kind: 'comment', id: c.seedCommentId, order: it.order + (idx + 1) / 1000, text: c.body, context: ctx, prev });
        prev = c.body;
      });
    } else {
      timeline.push({ kind: 'page', id: it.page.seedId, order: it.order, text: it.page.body, context: it.page.title, prev: '' });
    }
  }
  return {
    timeline,
    unitById: new Map(timeline.map((u) => [u.id, u])),
    gt,
    gtDecisionLocs: new Set(gt.decisions.flatMap((d) => arr(d.location))),
    decLoc: new Map(gt.decisions.map((d) => [d.id, arr(d.location)])),
  };
}

module.exports = { loadSeed, arr, short };