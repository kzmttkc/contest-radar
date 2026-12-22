/**
 * An optional check against vet402 (https://vet402.com/docs/api) before a paid call is signed.
 * Off unless VET402_API_KEY is set. vet402 probes x402 seller URLs and returns a decision
 * about paying one URL.
 *
 * One budget covers both requests (VET402_TIMEOUT_MS on the env argument, default 5 seconds).
 * An optional outer signal joins that budget through AbortSignal.any. If either aborts, the
 * check fails open and does not throw, so the paid call still goes ahead.
 * Only ALLOW, WARN, and BLOCK count. Anything else, a URL vet402 does not list for this
 * method, or any error: the call goes ahead. Only BLOCK stops the call (Vet402BlockError).
 *
 * A resource id is cached by API base, method, and URL (at most 500, the oldest is dropped
 * on insert, and an entry expires after 1 hour). A miss is not cached, so a record vet402
 * adds later is picked up next time. A cached id is removed when the decision request fails,
 * so the next call resolves again.
 */

const DEFAULT_TIMEOUT_MS = 5_000;
const CACHE_TTL_MS = 60 * 60 * 1_000;
const MAX_IDS = 500;
const DECISIONS = new Set(["ALLOW", "WARN", "BLOCK"]);

// API base + method + URL → { id, at }. Insertion order is oldest-first.
const ids = new Map();

export class Vet402BlockError extends Error {
  constructor(url, resourceId) {
    super(`vet402 BLOCK: ${url} refused before payment (resource ${resourceId})`);
    this.name = "Vet402BlockError";
    this.url = url;
    this.resourceId = resourceId;
  }
}

export function resetVet402Cache() {
  ids.clear();
}

function api(env) {
  const configured = env.VET402_BASE_URL?.trim();
  const base = configured ? configured : "https://vet402.com/api/v1";
  return base.replace(/\/+$/, "");
}

function timeoutMs(env) {
  const raw = env?.VET402_TIMEOUT_MS;
  if (raw == null || String(raw).trim() === "") return DEFAULT_TIMEOUT_MS;
  const n = Number(raw);
  // A test may shorten the budget. It never goes above 5 seconds.
  return Number.isFinite(n) && n > 0 && n <= DEFAULT_TIMEOUT_MS ? n : DEFAULT_TIMEOUT_MS;
}

function cacheKey(base, method, url) {
  return JSON.stringify([base, method, url]);
}

function cachedId(key) {
  const hit = ids.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    ids.delete(key);
    return undefined;
  }
  return hit.id;
}

function remember(key, id) {
  const now = Date.now();
  const existing = ids.get(key);
  if (existing && now - existing.at <= CACHE_TTL_MS) return;
  if (existing) ids.delete(key);
  if (ids.size >= MAX_IDS) {
    const oldest = ids.keys().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
  ids.set(key, { id, at: now });
}

function failOpen(e) {
  return { checked: false, note: `vet402: ${String(e?.message ?? e).slice(0, 80)}` };
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  const message = reason == null ? "This operation was aborted" : String(reason);
  throw new DOMException(message, "AbortError");
}

async function getJson(url, fetchFn, headers, signal) {
  // Already aborted: do not wait for a response that will not be used.
  throwIfAborted(signal);
  const res = await fetchFn(url, { headers, signal });
  throwIfAborted(signal);
  if (!res.ok) throw new Error(`vet402 HTTP ${res.status}`);
  return res.json();
}

/**
 * Only a record for this method counts. A decision made from another method's record is not
 * used, so the URL is treated as not listed and only the method vet402 has is noted.
 */
function missNote(r, url) {
  const other = r?.method_fallback?.matched_method ?? r?.endpoints?.find((e) => e.canonical_url === url)?.method;
  return other ? `vet402: method mismatch (only ${other} on record)` : "vet402: url not listed";
}

// env defaults to process.env. createBuySession passes that default, and the run deadline when
// one is set. A test passes its own env object, so a test env does not pick up an outside key.
export async function checkBeforePay(url, method, env = process.env, fetchFn = fetch, outerSignal = null) {
  const key = env.VET402_API_KEY?.trim();
  if (!key) return { checked: false };
  const base = api(env);
  const headers = { Authorization: `Bearer ${key}` };
  const stored = cacheKey(base, method, url);
  try {
    // Inside try, so a bad VET402_TIMEOUT_MS fails open like any other error.
    // The outer signal shares this budget. An abort from either one fails open.
    const budget = AbortSignal.timeout(timeoutMs(env));
    const signal = outerSignal == null ? budget : AbortSignal.any([budget, outerSignal]);
    let id = cachedId(stored);
    if (!id) {
      const r = await getJson(
        `${base}/resolve?method=${encodeURIComponent(method)}&network=eip155%3A42220&q=${encodeURIComponent(url)}`,
        fetchFn,
        headers,
        signal,
      );
      id = r?.resource?.resource_id;
      if (!id) return { checked: false, note: missNote(r, url) };
      remember(stored, id);
    }
    try {
      const d = await getJson(
        `${base}/resources/${encodeURIComponent(id)}/decision?role=payer&network=eip155%3A42220`,
        fetchFn,
        headers,
        signal,
      );
      const recommendation = String(d?.recommendation ?? "").trim().toUpperCase();
      if (!DECISIONS.has(recommendation)) return { checked: false, note: "vet402: unknown recommendation" };
      return { checked: true, recommendation, resourceId: id };
    } catch (e) {
      ids.delete(stored);
      return failOpen(e);
    }
  } catch (e) {
    return failOpen(e);
  }
}
