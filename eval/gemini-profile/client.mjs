/**
 * Direct Google AI Studio client for the Gemini reading/billing receipts.
 *
 * Talks to generativelanguage.googleapis.com directly (NOT through the proxy),
 * so the receipt can be produced before the google.ts wire lane exists.
 *
 * The API key is read from GEMINI_API_KEY (or GOOGLE_API_KEY) at call time and
 * is NEVER written to disk, results, or logs. Keep it in your env only.
 */
// Multiple free-tier keys aggregate the per-day cap: each project gets its own
// 20 generateContent/day. Provide them comma-separated in GEMINI_API_KEYS
// (GEMINI_API_KEY / GOOGLE_API_KEY still work for a single key). Keys are read
// from the env only — never written to disk, results, or logs.
const KEYS = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
let ki = 0;                       // active key index
const exhausted = new Set();      // keys that hit their per-day cap
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.6-flash';
const BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Light per-minute pacing (the per-day cap is the binding limit once rotating).
const MIN_INTERVAL_MS = Number(process.env.GEMINI_MIN_INTERVAL_MS || 2500);
let nextAllowedAt = 0;
async function pace() {
  const now = Date.now();
  if (now < nextAllowedAt) await sleep(nextAllowedAt - now);
  nextAllowedAt = Date.now() + MIN_INTERVAL_MS;
}
function retryDelayMs(j, fallback) {
  const d = j?.error?.details?.find((x) => String(x['@type']).includes('RetryInfo'))?.retryDelay;
  const m = typeof d === 'string' && /^([\d.]+)s$/.exec(d);
  return m ? Math.ceil(parseFloat(m[1]) * 1000) + 500 : fallback;
}
function isPerDay(j) {
  return (j?.error?.details || []).some((x) => String(x['@type']).includes('QuotaFailure')
    && (x.violations || []).some((v) => /PerDay/i.test(String(v.quotaId))));
}
/** Advance to the next non-exhausted key; false when all are spent. */
function rotateKey() {
  exhausted.add(ki);
  for (let n = 0; n < KEYS.length; n++) {
    const cand = (ki + 1 + n) % KEYS.length;
    if (!exhausted.has(cand)) { ki = cand; return true; }
  }
  return false;
}

export function requireKey() {
  if (KEYS.length === 0) throw new Error('no key — set GEMINI_API_KEYS (comma-separated) or GEMINI_API_KEY');
  return true;
}
export const model = () => MODEL;
export const keyCount = () => KEYS.length;
export const activeKey = () => ki;

async function post(method, body, tries = 6) {
  requireKey();
  let last;
  for (let i = 0; i < tries; i++) {
    await pace();
    let r;
    try {
      r = await fetch(`${BASE}/${MODEL}:${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': KEYS[ki] },
        body: JSON.stringify(body),
      });
    } catch (e) {
      last = `network ${e.message}`;
      await sleep(3000 * (i + 1));
      continue;
    }
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j;
    last = `HTTP ${r.status}: ${(j?.error?.message || JSON.stringify(j)).slice(0, 120)}`;
    if (r.status === 429) {
      if (isPerDay(j)) {
        if (!rotateKey()) throw new Error(`all ${KEYS.length} keys hit the per-day cap`);
        i--; continue;                 // fresh key: don't burn a retry
      }
      await sleep(retryDelayMs(j, 8000 * (i + 1))); continue; // per-minute: wait
    }
    if (r.status === 503 || r.status >= 500) { await sleep(5000 * (i + 1)); continue; }
    throw new Error(last);
  }
  throw new Error(`gave up after ${tries}: ${last}`);
}

/** Real token count for a rendered PNG (billing ground truth). Free endpoint. */
export async function countImageTokens(pngB64) {
  const j = await post('countTokens', {
    contents: [{ parts: [{ inlineData: { mimeType: 'image/png', data: pngB64 } }] }],
  });
  return j.totalTokens;
}

/** Generate against a parts array; returns { text, finishReason, usage }. */
export async function generate(parts, { maxOutputTokens = 4096 } = {}) {
  const j = await post('generateContent', {
    contents: [{ parts }],
    generationConfig: { maxOutputTokens, temperature: 0 },
  });
  const cand = j.candidates?.[0];
  const text = (cand?.content?.parts || []).map((p) => p.text).filter(Boolean).join('').trim();
  return { text, finishReason: cand?.finishReason, usage: j.usageMetadata || null };
}
