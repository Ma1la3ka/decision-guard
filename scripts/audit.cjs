// Prints a readable audit sheet for chosen tickets. Never reads the ground-truth file.
//   node scripts/audit.cjs export-fresh-A.json PHARM-1,CLIN-2,APPT-3 > audit.txt
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'seed', 'fresh');
const map = JSON.parse(fs.readFileSync(path.join(dir, 'import-map.json'), 'utf8'));
const exp = JSON.parse(fs.readFileSync(process.argv[2] || 'export-fresh-A.json', 'utf8'));
const want = (process.argv[3] || '').split(',').map((s) => s.trim()).filter(Boolean);
const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n) + ' [...]' : String(s || ''));

const issues = fs.readdirSync(dir)
  .filter((f) => /issues\.json$/.test(f))
  .flatMap((f) => { const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); return Array.isArray(d) ? d : d.issues || []; });
const bySeed = new Map(issues.map((i) => [i.seedId, i]));
const seedOfKey = new Map(Object.entries(map.issues).map(([seed, v]) => [v.key, seed]));
const commentById = new Map();
for (const [seedCommentId, v] of Object.entries(map.comments)) {
  const issue = bySeed.get(seedOfKey.get(v.issueKey));
  const c = issue && (issue.comments || []).find((x) => x.seedCommentId === seedCommentId);
  if (c) commentById.set(String(v.commentId), c.body);
}
const decByKey = new Map(exp.decisions.map((d) => [d.key, d]));
const where = (d) => {
  const s = (d && d.source) || {};
  return s.type === 'page' ? `page "${s.title || s.pageId}"` : `${s.issueKey || 'ticket'} ${s.type === 'issue' ? '(description)' : '(comment)'}`;
};

let n = 0;
for (const a of exp.alerts.filter((x) => want.includes(x.issueKey))) {
  n++;
  const issue = bySeed.get(seedOfKey.get(a.issueKey));
  const isTicket = String(a.commentId).startsWith('issue:');
  const work = isTicket ? `${issue.summary}\n${issue.description || ''}` : commentById.get(String(a.commentId)) || '(comment text not found)';
  const d = decByKey.get(a.decisionKey);
  console.log(`=== ${n}. ${a.issueKey} (${isTicket ? 'new ticket' : 'comment'}) | ${a.origin} | confidence ${a.confidence} ===`);
  console.log('WORK:    ', clip(work, 700));
  console.log('DECISION:', where(d), '-', clip(d && d.text, 500));
  console.log('ALERT SAYS:', a.reason);
  console.log('');
}
if (!n) console.log('No alerts found for those tickets. Check the ticket keys.');