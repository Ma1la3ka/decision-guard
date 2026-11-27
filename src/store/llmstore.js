import { kvs } from '@forge/kvs';

const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');
const day = () => new Date().toISOString().slice(0, 10);
const usageKey = (model) => `usage:${safe(model)}:${day()}`;
const totalKey = () => `usage:total:${day()}`;

// Max AI calls per site per day (all models together). Change with: forge variables set LLM_DAILY_CAP 150
export const dailyCap = () => Number(process.env.LLM_DAILY_CAP) || 150;

export async function totalUsage() {
  try { return Number(await kvs.get(totalKey())) || 0; } catch (e) { return 0; }
}

export const kvsStore = {
  async cacheGet(h) {
    try { return (await kvs.get(`llm:${h}`)) || null; } catch (e) { return null; }
  },
  async cacheSet(h, data) {
    try { await kvs.set(`llm:${h}`, data); } catch (e) { /* cache is best effort */ }
  },
  // At the daily cap every model reports "full", so the client refuses and the app falls back to rules.
  async usage(model) {
    try {
      if ((await totalUsage()) >= dailyCap()) return Number.MAX_SAFE_INTEGER;
      return Number(await kvs.get(usageKey(model))) || 0;
    } catch (e) { return 0; }
  },
  async record(model) {
    try {
      await kvs.set(usageKey(model), (Number(await kvs.get(usageKey(model))) || 0) + 1);
      await kvs.set(totalKey(), (await totalUsage()) + 1);
    } catch (e) { /* best effort */ }
  },
};