import { kvs } from '@forge/kvs';
import { createHash } from 'crypto';

const MODEL = process.env.EMBED_MODEL || 'gemini-embedding-001';
const DIM = 768;
const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

function normalise(v) {
  const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1;
  return v.map((x) => Math.round((x / n) * 1e5) / 1e5);
}

async function embedText(text, taskType) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY missing');
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:embedContent`, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      content: { parts: [{ text: String(text).slice(0, 2000) }] },
      taskType,
      outputDimensionality: DIM,
    }),
  });
  if (!res.ok) throw new Error(`Embedding ${res.status}: ${(await res.text()).slice(0, 150)}`);
  const data = await res.json();
  const v = data.embedding && data.embedding.values;
  if (!Array.isArray(v) || !v.length) throw new Error('Embedding: empty response');
  return normalise(v);
}

export const embedQuery = (text) => embedText(text, 'RETRIEVAL_QUERY');

// Vectors for decisions, cached in storage by text hash. Embeds at most `cap` missing ones per call.
export async function ensureVectors(decs, cap = 40) {
  const out = new Map();
  let made = 0;
  for (const d of decs) {
    const h = hash(d.text);
    const cached = await kvs.get(`vec:${d.key}`);
    if (cached && cached.h === h && Array.isArray(cached.v)) {
      out.set(d.key, cached.v);
      continue;
    }
    if (made >= cap) continue;
    const v = await embedText(d.text, 'RETRIEVAL_DOCUMENT');
    await kvs.set(`vec:${d.key}`, { h, v });
    out.set(d.key, v);
    made++;
  }
  return { vectors: out, made };
}

// Vectors are unit length, so the dot product is the cosine similarity.
export function rankBySimilarity(queryVec, vectors) {
  const out = [];
  for (const [key, v] of vectors) {
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[i] * queryVec[i];
    out.push({ key, sim: s });
  }
  return out.sort((a, b) => b.sim - a.sim);
}