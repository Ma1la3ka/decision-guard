// LLM client: multi-provider (Gemini + Groq), rate limiting, daily quota guard, persistent cache,
// retries, circuit breaker, provider failover, strict JSON. No dependencies (Node 18+ fetch).
// Provider details live only in this file.
//
// Model specs:  "gemini-3.1-flash-lite"  (Gemini, the default provider)
//               "groq:llama-3.3-70b-versatile"  (Groq)
// Env: LLM_MODEL (or GEMINI_MODEL) = primary, LLM_FALLBACK_MODELS = comma-separated backups,
//      GEMINI_API_KEY, GROQ_API_KEY, GEMINI_RPM/RPD, GROQ_RPM/RPD (or LLM_RPM/LLM_RPD for all).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..', '..');
const CACHE_DIR = path.join(ROOT, '.cache', 'llm');
const USAGE_FILE = path.join(ROOT, '.cache', 'usage.json');

class QuotaError extends Error {}

const PROVIDERS = {
  gemini: { keyVar: 'GEMINI_API_KEY', label: 'Gemini', rpm: 5, rpd: 20 },
  groq: { keyVar: 'GROQ_API_KEY', label: 'Groq', rpm: 30, rpd: 1000 },
};

// "groq:llama-3.3-70b-versatile" -> { provider: 'groq', model: 'llama-3.3-70b-versatile', key: 'groq:llama-...' }
// A bare name means Gemini; its key stays the bare name so existing caches and counters remain valid.
function parseSpec(spec) {
  const s = String(spec).trim();
  const i = s.indexOf(':');
  if (i > 0 && PROVIDERS[s.slice(0, i)]) {
    const provider = s.slice(0, i);
    return { provider, model: s.slice(i + 1), key: provider === 'gemini' ? s.slice(i + 1) : s };
  }
  return { provider: 'gemini', model: s, key: s };
}

const cfg = () => {
  const model = process.env.LLM_MODEL || process.env.GEMINI_MODEL || 'gemini-3.8-flash';
  return {
    model,
    ...limits(parseSpec(model).provider), // rpm / rpd of the primary model's provider (for display)
    noCache: process.env.LLM_NOCACHE === '1',
    fallbacks: (process.env.LLM_FALLBACK_MODELS || '').split(',').map((x) => x.trim()).filter(Boolean),
    retryBaseMs: Number(process.env.LLM_RETRY_BASE_MS) || 10000,
  };
};

function limits(provider) {
  const P = provider.toUpperCase();
  const d = PROVIDERS[provider];
  return {
    rpm: Number(process.env[`${P}_RPM`]) || Number(process.env.LLM_RPM) || d.rpm,
    rpd: Number(process.env[`${P}_RPD`]) || Number(process.env.LLM_RPD) || d.rpd,
  };
}

let transport = null; // tests inject a fake transport
const setTransport = (fn) => { transport = fn; };

const stats = { calls: 0, cached: 0, promptTokens: 0, outputTokens: 0 };
const lastCallBy = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readUsage() {
  try { return JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')); } catch { return { calls: [] }; }
}
// Quota is tracked per model (each model has its own daily limit). No argument = all models.
function callsLast24h(modelKey) {
  const now = Date.now();
  return (readUsage().calls || []).filter((e) => now - (e.t || e) < 86400000 && (!modelKey || e.m === modelKey)).length;
}
function recordCall(modelKey) {
  const u = readUsage();
  const now = Date.now();
  u.calls = (u.calls || []).filter((e) => now - (e.t || e) < 86400000);
  u.calls.push({ t: now, m: modelKey });
  fs.mkdirSync(path.dirname(USAGE_FILE), { recursive: true });
  fs.writeFileSync(USAGE_FILE, JSON.stringify(u));
}

// Temporary failures worth retrying: rate limits, server errors, dropped connections.
const NET_CODES = ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'];
const isNetwork = (e) => (e.name === 'TypeError' && /fetch failed/i.test(e.message)) || NET_CODES.includes(e.cause && e.cause.code);
const isTransient = (e) => e.status === 429 || e.status >= 500 || isNetwork(e);

const validationError = (msg) => { const e = new Error(msg); e.isValidation = true; return e; };

function parseJson(text) {
  let t = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = t.search(/[\[{]/);
  if (start > 0) t = t.slice(start);
  return JSON.parse(t);
}

function httpError(label, res, data, raw) {
  const msg = (data && data.error && data.error.message) || String(raw).slice(0, 200);
  const err = new Error(`${label} ${res.status}: ${msg}`);
  err.status = res.status;
  err.daily = /per\s*day|\bRPD\b|\bTPD\b|daily/i.test(msg);
  const hdr = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
  const m = /(?:retry|try again) in ([\d.]+)\s*(ms|s)/i.exec(msg);
  err.retryAfter = hdr > 0 ? Math.ceil(hdr * 1000) + 500 : m ? Math.ceil(Number(m[1]) * (m[2].toLowerCase() === 'ms' ? 1 : 1000)) + 1000 : 0;
  return err;
}

async function callModel({ system, prompt, spec }) {
  const s = parseSpec(spec);
  if (transport) return transport({ system, prompt, model: s.model, provider: s.provider }); // test/mock: no quota, no waiting
  const P = PROVIDERS[s.provider];
  const apiKey = process.env[P.keyVar];
  if (!apiKey) throw new Error(`Set ${P.keyVar} first (never commit it).`);
  const lim = limits(s.provider);
  if (callsLast24h(s.key) >= lim.rpd) {
    throw new QuotaError(`Local daily limit reached (${lim.rpd} calls to ${s.key} in the last 24h). Cached results are kept; rerun later.`);
  }
  const wait = (lastCallBy[s.provider] || 0) + 60000 / lim.rpm + 500 - Date.now();
  if (wait > 0) await sleep(wait);
  lastCallBy[s.provider] = Date.now();
  recordCall(s.key);

  if (s.provider === 'groq') {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: s.model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
        temperature: 0,
        max_completion_tokens: 8000,
      }),
    });
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch { /* keep raw */ }
    if (!res.ok) throw httpError(P.label, res, data, raw);
    const u = (data && data.usage) || {};
    return {
      text: (((data.choices || [])[0] || {}).message || {}).content || '',
      promptTokens: u.prompt_tokens || 0,
      outputTokens: u.completion_tokens || 0,
    };
  }

  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${s.model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json' },
    }),
  });
  const raw = await res.text();
  let data = null;
  try { data = JSON.parse(raw); } catch { /* keep raw */ }
  if (!res.ok) throw httpError(P.label, res, data, raw);
  const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
  const u = data.usageMetadata || {};
  return {
    text: parts.filter((p) => p.text && !p.thought).map((p) => p.text).join(''),
    promptTokens: u.promptTokenCount || 0,
    outputTokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
  };
}

// validate(data) must throw validationError(...) on bad shape.
// Transient errors (429/5xx/network) are retried with exponential backoff; with backups configured
// a struggling model is abandoned quickly and paused (circuit breaker). Results are cached per model.
const cacheFile = (spec, system, prompt) =>
  path.join(CACHE_DIR, crypto.createHash('sha256').update(JSON.stringify([transport ? 'MOCK' : parseSpec(spec).key, system, prompt])).digest('hex') + '.json');

async function tryModel(spec, { system, prompt, validate }, c, maxTransient = 6) {
  let transient = 0;
  let invalid = 0;
  for (;;) {
    try {
      const r = await callModel({ system, prompt: invalid > 0 ? `${prompt}\n\nReturn ONLY valid JSON in the required format.` : prompt, spec });
      stats.calls++;
      stats.promptTokens += r.promptTokens;
      stats.outputTokens += r.outputTokens;
      const data = parseJson(r.text);
      if (validate) validate(data);
      return data;
    } catch (e) {
      if (e instanceof QuotaError) throw e;
      if (e.daily) throw new QuotaError(e.message);
      if (isTransient(e)) {
        if (++transient >= maxTransient) throw e;
        const wait = e.retryAfter || Math.min(12 * c.retryBaseMs, c.retryBaseMs * 2 ** (transient - 1));
        process.stderr.write(`\n  [${spec}] ${e.status || 'network error'} - retrying in ${Math.round(wait / 1000)}s (attempt ${transient + 1}/${maxTransient})\n`);
        await sleep(wait);
        continue;
      }
      if (e.name === 'SyntaxError' || e.isValidation) {
        if (++invalid >= 3) throw e;
        continue;
      }
      throw e;
    }
  }
}

const BREAKER_MS = 10 * 60 * 1000;
const downUntil = new Map();

async function generateJson({ system, prompt, validate }) {
  const c = cfg();
  const chain = [c.model, ...c.fallbacks.filter((m) => m !== c.model)];
  if (!c.noCache) {
    for (const m of chain) {
      const f = cacheFile(m, system, prompt);
      if (fs.existsSync(f)) {
        stats.cached++;
        return { data: JSON.parse(fs.readFileSync(f, 'utf8')), cached: true, model: m };
      }
    }
  }
  const healthy = chain.filter((m) => !(downUntil.get(m) > Date.now()));
  const order = healthy.length ? healthy : chain; // everything down: try anyway
  let lastErr;
  for (let i = 0; i < order.length; i++) {
    const m = order[i];
    const last = i === order.length - 1;
    try {
      const data = await tryModel(m, { system, prompt, validate }, c, last ? 6 : 2);
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(cacheFile(m, system, prompt), JSON.stringify(data));
      return { data, cached: false, model: m };
    } catch (e) {
      lastErr = e;
      const recoverable = e instanceof QuotaError || isTransient(e);
      if (!recoverable && chain.length === 1) throw e;
      if (recoverable && chain.length > 1) downUntil.set(m, Date.now() + BREAKER_MS);
      if (!recoverable && !(e.isValidation || e.name === 'SyntaxError')) throw e; // e.g. bad API key: do not hide it
      if (!last) process.stderr.write(`\n  [${m}] unavailable (${e.message.slice(0, 60)}), switching to ${order[i + 1]} (paused 10 min)\n`);
    }
  }
  throw lastErr;
}

module.exports = { generateJson, setTransport, stats, QuotaError, validationError, cfg, callsLast24h, parseSpec };