import { kvs } from '@forge/kvs';

const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');
const day = () => new Date().toISOString().slice(0, 10);
const usageKey = (model) => `usage:${safe(model)}:${day()}`;

export const kvsStore = {
  async cacheGet(h) {
    try { return (await kvs.get(`llm:${h}`)) || null; } catch (e) { return null; }
  },
  async cacheSet(h, data) {
    try { await kvs.set(`llm:${h}`, data); } catch (e) { /* cache is best effort */ }
  },
  async usage(model) {
    try { return Number(await kvs.get(usageKey(model))) || 0; } catch (e) { return 0; }
  },
  async record(model) {
    try { await kvs.set(usageKey(model), (Number(await kvs.get(usageKey(model))) || 0) + 1); } catch (e) { /* best effort */ }
  },
};