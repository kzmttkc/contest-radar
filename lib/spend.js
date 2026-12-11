// The one place where a paid call is allowed to spend.
//
// Every paid call in Contest Radar asks a SpendGuard first: x402 payments to buy and Agent402 (lib/buy.js),
// personal scans paid from a caller's wallet (lib/scan-client.js), and model calls to DeepSeek or SERV
// (lib/llm.js, lib/verdict.js). The guard is plain code, not a prompt: if a charge would take the total past
// the cap it throws, and the caller never sends the request.
//
// Amounts are integer micro-USD (6 decimals, same units as USDC atomic amounts): 10_000n = $0.01.
// charge() checks and commits in one synchronous step, so concurrent async callers cannot both slip under
// the cap: JavaScript runs one charge() to completion before the next starts.

export class SpendCapError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "SpendCapError";
    this.code = "SPEND_CAP";
    Object.assign(this, details);
  }
}

/** Accepts a bigint or a safe non-negative integer number; anything else is refused. */
export function toMicro(value, what = "amount") {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return BigInt(value.trim());
  throw new SpendCapError(`${what} must be an integer number of micro-USD, got ${typeof value} ${String(value).slice(0, 40)}`);
}

/** Dollars (number) -> micro-USD, rounded up so estimates never undercount. */
export const usdToMicro = (usd) => BigInt(Math.ceil(Number(usd) * 1e6));
export const microToUsd = (micro) => Number(micro) / 1e6;

/**
 * createSpendGuard({ perCall, perRun, label }) -> guard
 *   guard.charge(amount, what)  commit `amount` or throw SpendCapError; returns the receipt
 *   guard.refund(receipt)       give back a charge whose request was never sent or was not billed
 *   guard.spent() / remaining() / log()
 */
export function createSpendGuard({ perCall, perRun, label = "run" } = {}) {
  const maxCall = toMicro(perCall, "perCall");
  const maxRun = toMicro(perRun, "perRun");
  if (maxCall <= 0n || maxRun <= 0n) throw new SpendCapError("caps must be positive");
  if (maxCall > maxRun) throw new SpendCapError("perCall cap cannot exceed perRun cap");

  let spent = 0n;
  const entries = [];

  function charge(amount, what = "call") {
    const a = toMicro(amount, `${what} amount`);
    if (a <= 0n) throw new SpendCapError(`${what}: amount must be positive, got ${a}`, { amount: a });
    if (a > maxCall) throw new SpendCapError(`${what}: ${a} over per-call cap ${maxCall}`, { amount: a, cap: maxCall });
    if (spent + a > maxRun) throw new SpendCapError(`${label} budget exhausted: ${spent} spent + ${a} > ${maxRun}`, { amount: a, spent, cap: maxRun });
    spent += a;
    const receipt = Object.freeze({ id: entries.length, what, amount: a, at: Date.now() });
    entries.push(receipt);
    return receipt;
  }

  const refunded = new Set();
  function refund(receipt) {
    const e = entries[receipt?.id];
    if (!e || e !== receipt) throw new SpendCapError("refund: unknown receipt");
    if (refunded.has(e.id)) throw new SpendCapError("refund: already refunded");
    refunded.add(e.id);
    spent -= e.amount;
    return e.amount;
  }

  return Object.freeze({
    label,
    perCall: maxCall,
    perRun: maxRun,
    charge,
    refund,
    spent: () => spent,
    remaining: () => maxRun - spent,
    log: () => entries.map((e) => ({ ...e, refunded: refunded.has(e.id) })),
  });
}
