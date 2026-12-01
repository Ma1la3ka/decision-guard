// Replays every ticket and comment of a dataset through the app, in chunks.
//   set URL=<web trigger url>   (the fresh site's)        node scripts/replay.cjs --key=YOURKEY [--dir=seed/fresh] [--dry]
const fs = require('fs');
const path = require('path');

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const dir = path.join(__dirname, '..', arg('dir', 'seed/fresh'));
const key = arg('key');
const url = process.env.URL;
const map = JSON.parse(fs.readFileSync(path.join(dir, 'import-map.json'), 'utf8'));

const tickets = Object.values(map.issues).map((i) => ({ t: 'k', v: i.key }));
const comments = Object.values(map.comments).map((c) => ({ t: 'c', v: `${c.issueKey}:${c.commentId}` }));
const items = [...tickets, ...comments];
const CHUNK = 140; // 140 x 6s = 14 minutes
const chunks = [];
for (let i = 0; i < items.length; i += CHUNK) chunks.push(items.slice(i, i + CHUNK));

console.log(`${tickets.length} tickets + ${comments.length} comments = ${items.length} items in ${chunks.length} chunks`);
if (process.argv.includes('--dry')) process.exit(0);
if (!url || !key) { console.error('Set URL (the web trigger url) and pass --key=...'); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  for (let i = 0; i < chunks.length; i++) {
    const keys = chunks[i].filter((x) => x.t === 'k').map((x) => x.v).join(',');
    const cm = chunks[i].filter((x) => x.t === 'c').map((x) => x.v).join(',');
    const res = await fetch(`${url}?key=${encodeURIComponent(key)}&replay=1&keys=${keys}&comments=${cm}`);
    console.log(`chunk ${i + 1}/${chunks.length}: ${res.status} ${await res.text()}`);
    if (i < chunks.length - 1) { console.log('waiting 14.5 minutes for this chunk to finish...'); await sleep(14.5 * 60 * 1000); }
  }
  console.log('All chunks queued. Wait another 15 minutes for the last one to finish, then export.');
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });