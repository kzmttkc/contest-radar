// DeepSeek chat client (OpenAI-compatible /chat/completions over plain fetch; no SDK dependency).
//
// Every DeepSeek call charges a SpendGuard (lib/spend.js) with a worst-case estimate BEFORE the request is
// sent. If the estimate would push the guard over its cap, the call is refused and nothing goes out.
// The API key is read from DEEPSEEK_API_KEY and only ever placed in the Authorization header.
import { createSpendGuard, SpendCapError } from "./spend.js";

const base = process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com";
export const DEEPSEEK_URL = /\/chat\/completions\/?$/.test(base) ? base : `${base.replace(/\/+$/, "")}/chat/completions`;
export const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || "deepseek-chat";

// Prices in micro-USD per 1M tokens. Defaults are deliberately the high (peak) end of DeepSeek's published
// prices so the pre-call estimate over-counts; override with the env vars if the price list changes.
const envInt = (name, dflt) => (/^\d+$/.test(process.env[name] || "") ? Number(process.env[name]) : dflt);
export const PRICE = Object.freeze({
  inMiss: envInt("DEEPSEEK_PRICE_IN_MICRO_PER_M", 300_000), // $0.30 / 1M input tokens (cache miss)
  inHit: envInt("DEEPSEEK_PRICE_HIT_MICRO_PER_M", 30_000), // $0.03 / 1M input tokens (cache hit)
  out: envInt("DEEPSEEK_PRICE_OUT_MICRO_PER_M", 1_200_000), // $1.20 / 1M output tokens
});
const DEFAULT_MAX_TOKENS = 4096;

/**
 * Worst-case cost of a request body in micro-USD: ASCII at ~3 chars per token (over-counts English),
 * any non-ASCII character (CJK, emoji) at 2 tokens, plus max_tokens out.
 */
export function estimateMicro(body, price = PRICE) {
  const s = JSON.stringify(body?.messages ?? "");
  const nonAscii = (s.match(/[^\x00-\x7f]/gu) || []).length;
  const inTok = Math.ceil((s.length - nonAscii) / 3 + nonAscii * 2);
  const outTok = Number.isSafeInteger(body?.max_tokens) && body.max_tokens > 0 ? body.max_tokens : DEFAULT_MAX_TOKENS;
  return BigInt(Math.max(1, Math.ceil((inTok * price.inMiss + outTok * price.out) / 1e6)));
}

/** Actual cost from the response's usage block, in micro-USD (null when usage is missing). */
export function actualMicro(usage, price = PRICE) {
  if (!usage || typeof usage !== "object") return null;
  const hit = Number(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0);
  const miss = Number(usage.prompt_cache_miss_tokens ?? Math.max(0, Number(usage.prompt_tokens || 0) - hit));
  const out = Number(usage.completion_tokens || 0);
  return BigInt(Math.ceil((hit * price.inHit + miss * price.inMiss + out * price.out) / 1e6));
}

// One guard for model calls made outside a scan run (e.g. /api/verdict, MCP). $0.02 per call and
// MODEL_MAX_PER_HOUR_MICRO per process per clock hour (default $1, never above $5). A fresh guard starts
// each hour, so a long-lived server pauses at the cap instead of failing forever.
let hourly = { hour: -1, guard: null };
export function modelGuard(now = Date.now()) {
  const hour = Math.floor(now / 3_600_000);
  if (hourly.hour !== hour) {
    const want = BigInt(envInt("MODEL_MAX_PER_HOUR_MICRO", 1_000_000));
    hourly = { hour, guard: createSpendGuard({ perCall: 20_000n, perRun: want < 5_000_000n ? (want > 20_000n ? want : 20_000n) : 5_000_000n, label: "model (this hour)" }) };
  }
  return hourly.guard;
}

// Statuses DeepSeek rejects before running the model (bad request, auth, no balance, bad params): not billed.
const NOT_BILLED = new Set([400, 401, 402, 422]);

/**
 * POST an OpenAI-style chat body to DeepSeek. Returns { json, cost: { estimateMicro, actualMicro, usd } }.
 * Throws SpendCapError (request never sent) when the guard refuses.
 */
export async function deepseekChat(body, { key = process.env.DEEPSEEK_API_KEY, fetchImpl = fetch, signal, guard = modelGuard() } = {}) {
  if (!key) throw new Error("DEEPSEEK_API_KEY is not set");
  const req = { model: DEEPSEEK_MODEL, ...body };
  const estimate = estimateMicro(req);
  const receipt = guard.charge(estimate, `deepseek ${req.model}`); // throws before any network I/O
  // A network error or timeout keeps the charge: the request may have reached DeepSeek (fail closed).
  const res = await fetchImpl(DEEPSEEK_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(req),
    signal: signal || AbortSignal.timeout(110_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (NOT_BILLED.has(res.status)) guard.refund(receipt);
    throw new Error(`DeepSeek ${res.status}: ${json?.error?.message || JSON.stringify(json).slice(0, 200)}`);
  }
  const actual = actualMicro(json.usage);
  return { json, cost: { estimateMicro: estimate, actualMicro: actual, usd: actual === null ? null : Number(actual) / 1e6 } };
}

export { SpendCapError };
