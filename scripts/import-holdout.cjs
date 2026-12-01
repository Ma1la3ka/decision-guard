// Imports a dataset folder into a Jira + Confluence site. Separate from import-seed.cjs.
//   node scripts/import-holdout.cjs --dry --dir=seed/fresh --site=codegeist-fresh.atlassian.net --space=FRSH
//   node scripts/import-holdout.cjs        --dir=seed/fresh --site=codegeist-fresh.atlassian.net --space=FRSH --comment-delay=8000
// Options: --dir  --site  --space  --spacename  --comment-delay (ms between comments)
// Needs: set ATLASSIAN_EMAIL=...   set ATLASSIAN_TOKEN=...   (never paste or commit them)
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const SITE = 'https://' + opt('site', 'codegeist-alpha.atlassian.net').replace(/^https?:\/\//, '').replace(/\/+$/, '');
const EMAIL = process.env.ATLASSIAN_EMAIL;
const TOKEN = process.env.ATLASSIAN_TOKEN;
const DIR = path.resolve(__dirname, '..', opt('dir', 'seed/holdout'));
const SPACE_KEY = opt('space', 'SFRT');
const SPACE_NAME = opt('spacename', 'Evaluation Pages');
const COMMENT_DELAY = Number(opt('comment-delay', 4000)); // lets the app finish each AI check before the next comment
const mapPath = path.join(DIR, 'import-map.json');

if (!DRY && (!EMAIL || !TOKEN)) {
  console.error('Set ATLASSIAN_EMAIL and ATLASSIAN_TOKEN first.');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const auth = 'Basic ' + Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64');

async function api(method, url, body, attempt = 1) {
  try {
    const res = await fetch(SITE + url, {
      method,
      headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if ((res.status === 429 || res.status >= 500) && attempt <= 4) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 1500 * attempt;
      await sleep(wait);
      return api(method, url, body, attempt + 1);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    if (attempt <= 4) {
      await sleep(1500 * attempt);
      return api(method, url, body, attempt + 1);
    }
    throw e;
  }
}

const adf = (text) => ({
  type: 'doc',
  version: 1,
  content: String(text || ' ')
    .split(/\n{2,}/)
    .filter(Boolean)
    .map((para) => {
      const content = [];
      para.split('\n').forEach((line, i) => {
        if (i) content.push({ type: 'hardBreak' });
        if (line) content.push({ type: 'text', text: line });
      });
      return { type: 'paragraph', content };
    }),
});

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function toStorage(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) { rows.push(lines[i]); i++; }
      const cells = rows
        .filter((r) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(r))
        .map((r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => esc(c.trim())));
      out.push(
        '<table><tbody>' +
          cells.map((r, idx) => '<tr>' + r.map((c) => (idx === 0 ? `<th>${c}</th>` : `<td>${c}</td>`)).join('') + '</tr>').join('') +
          '</tbody></table>'
      );
      continue;
    }
    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) out.push(`<h${h[1].length}>${esc(h[2])}</h${h[1].length}>`);
    else if (line.trim()) out.push(`<p>${esc(line.trim())}</p>`);
    i++;
  }
  return out.join('');
}

// ---- read the folder by file-name pattern (works for any dataset folder) ---------------------
const files = fs.readdirSync(DIR);
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
const listOf = (d, k) => (Array.isArray(d) ? d : d[k] || []);
const issues = files.filter((f) => /issues\.json$/.test(f)).flatMap((f) => listOf(readJson(f), 'issues'));
const pageFile = files.find((f) => /confluence-pages\.json$/.test(f));
const pages = pageFile ? listOf(readJson(pageFile), 'pages') : [];
const peopleFile = files.find((f) => /people\.json$/.test(f));
const people = peopleFile ? listOf(readJson(peopleFile), 'people') : [];
const who = (a) => {
  const p = people.find((x) => x.id === a || x.name === a || x.handle === a);
  return p ? p.name : a;
};

// Jira project key: explicit field, else the middle part of an ID like H-DISP-S01.
const projectOf = (x) => {
  if (x.project) return String(x.project).toUpperCase();
  const parts = String(x.seedId).split('-');
  return (parts.length >= 3 ? parts[1] : parts[0]).toUpperCase();
};

const queue = [
  ...issues.map((x) => ({ kind: 'issue', x })),
  ...pages.map((x) => ({ kind: 'page', x })),
].sort((a, b) => (a.x.createdOrder ?? 0) - (b.x.createdOrder ?? 0));

(async () => {
  const projects = [...new Set(issues.map(projectOf))];
  const nComments = issues.reduce((n, i) => n + (i.comments || []).length, 0);
  console.log(`Site: ${SITE}`);
  console.log(`Folder: ${DIR}`);
  console.log(`Queue: ${issues.length} issues, ${nComments} comments, ${pages.length} pages`);
  console.log(`Jira projects needed (create them first, same keys): ${projects.join(', ')}`);
  console.log(`Confluence space: ${SPACE_KEY} (${SPACE_NAME})`);
  console.log(`Estimated time: about ${Math.round((nComments * (COMMENT_DELAY + 400)) / 60000)} minutes`);
  if (DRY) {
    console.log('Dry run, nothing sent. First 5 in order:', queue.slice(0, 5).map((q) => q.x.seedId));
    return;
  }

  const map = fs.existsSync(mapPath) ? JSON.parse(fs.readFileSync(mapPath, 'utf8')) : { issues: {}, comments: {}, pages: {} };
  const save = () => fs.writeFileSync(mapPath, JSON.stringify(map, null, 2));

  const typesByProject = {};
  for (const key of projects) {
    const r = await api('GET', `/rest/api/3/project/${key}`);
    if (!r.ok) throw new Error(`Jira project ${key} not found on ${SITE} (${r.status}). Create it with exactly this key, then rerun.`);
    typesByProject[key] = r.data.issueTypes.filter((t) => !t.subtask).map((t) => t.name);
  }
  console.log('Issue types:', typesByProject);

  let spaceId;
  let r = await api('GET', `/wiki/api/v2/spaces?keys=${SPACE_KEY}`);
  if (r.ok && r.data.results && r.data.results.length) {
    spaceId = r.data.results[0].id;
  } else {
    const c = await api('POST', '/wiki/rest/api/space', { key: SPACE_KEY, name: SPACE_NAME });
    if (!c.ok) throw new Error('Could not create space: ' + JSON.stringify(c.data));
    r = await api('GET', `/wiki/api/v2/spaces?keys=${SPACE_KEY}`);
    spaceId = r.data.results[0].id;
  }
  console.log('Confluence space id:', spaceId);

  for (const { kind, x } of queue) {
    if (kind === 'page') {
      if (map.pages[x.seedId]) continue;
      const res = await api('POST', '/wiki/api/v2/pages', {
        spaceId,
        status: 'current',
        title: x.title,
        body: { representation: 'storage', value: toStorage(x.body) },
      });
      if (!res.ok) { console.error('PAGE FAIL', x.seedId, res.status, JSON.stringify(res.data)); continue; }
      map.pages[x.seedId] = { id: res.data.id };
      save();
      console.log('page', x.seedId, '->', res.data.id);
      await sleep(COMMENT_DELAY);
    } else {
      const project = projectOf(x);
      let key = map.issues[x.seedId] && map.issues[x.seedId].key;
      if (!key) {
        const types = typesByProject[project] || ['Task'];
        const wanted = String(x.type || 'Task').toLowerCase();
        const type = types.find((t) => t.toLowerCase() === wanted) || (types.includes('Task') ? 'Task' : types[0]);
        const fields = {
          project: { key: project },
          summary: String(x.summary).slice(0, 250),
          issuetype: { name: type },
          labels: (x.labels || []).map((l) => String(l).replace(/\s+/g, '-')),
        };
        if (x.description) fields.description = adf(x.description);
        if (x.priority) fields.priority = { name: x.priority };

        let res = await api('POST', '/rest/api/3/issue', { fields });
        if (res.status === 400 && res.data && res.data.errors) {
          for (const k of Object.keys(res.data.errors)) delete fields[k];
          res = await api('POST', '/rest/api/3/issue', { fields });
        }
        if (!res.ok) { console.error('ISSUE FAIL', x.seedId, res.status, JSON.stringify(res.data)); continue; }
        key = res.data.key;
        map.issues[x.seedId] = { key };
        save();

        const want = String(x.status || '').toLowerCase();
        if (want && want !== 'to do') {
          const t = await api('GET', `/rest/api/3/issue/${key}/transitions`);
          const m = t.ok && t.data.transitions.find((tr) => tr.name.toLowerCase() === want || (tr.to && tr.to.name.toLowerCase() === want));
          if (m) await api('POST', `/rest/api/3/issue/${key}/transitions`, { transition: { id: m.id } });
        }
        await sleep(COMMENT_DELAY); // the app checks each new ticket against the decisions captured so far
      }

      for (const c of x.comments || []) {
        if (map.comments[c.seedCommentId]) continue;
        const cr = await api('POST', `/rest/api/3/issue/${key}/comment`, { body: adf(`[${who(c.author)}] ${c.body}`) });
        if (!cr.ok) { console.error('COMMENT FAIL', c.seedCommentId, cr.status, JSON.stringify(cr.data)); continue; }
        map.comments[c.seedCommentId] = { issueKey: key, commentId: cr.data.id };
        save();
        await sleep(COMMENT_DELAY); // the app checks each comment against the decisions captured so far
      }
      console.log('issue', x.seedId, '->', key, `(${(x.comments || []).length} comments)`);
    }
  }

  console.log(
    `Done. Issues: ${Object.keys(map.issues).length}/${issues.length}, ` +
      `comments: ${Object.keys(map.comments).length}/${nComments}, pages: ${Object.keys(map.pages).length}/${pages.length}`
  );
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});