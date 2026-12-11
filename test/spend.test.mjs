// Spending cap: lib/spend.js is the single gate every paid call passes through.
// Each test below would fail if a specific mutation were made to the guard (named in the test title).
import test from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey } from "viem/accounts";
import { createSpendGuard, SpendCapError, toMicro } from "../lib/spend.js";
import { deepseekChat, estimateMicro, actualMicro } from "../lib/llm.js";
import { verdict, verdictProvider } from "../lib/verdict.js";
import { createBuySession, paymentSelector } from "../lib/buy.js";

const guard = (perCall = 100n, perRun = 300n) => createSpendGuard({ perCall, perRun, label: "t" });
const okFetch = (calls) => async (url, init) => {
  calls.push({ url, body: JSON.parse(init.body) });
  return new Response(JSON.stringify({ model: "deepseek-chat", choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 1000, completion_tokens: 100 } }), { status: 200 });
};

test("cap boundary: spending exactly the cap is allowed, one unit more is refused (off-by-one: > vs >=)", () => {
  const g = guard(100n, 300n);
  g.charge(100n); g.charge(100n); g.charge(100n);
  assert.equal(g.spent(), 300n);
  assert.equal(g.remaining(), 0n);
  assert.throws(() => g.charge(1n), SpendCapError);
  assert.equal(g.spent(), 300n, "a refused charge must not be recorded");
});

test("per-call boundary: exactly perCall passes, perCall + 1 is refused", () => {
  const g = guard(100n, 1000n);
  assert.doesNotThrow(() => g.charge(100n));
  assert.throws(() => g.charge(101n), /per-call cap/);
});

test("negative, zero and non-integer amounts are refused (sign and type mutations)", () => {
  const g = guard();
  for (const bad of [-1n, -1, 0n, 0, 1.5, NaN, Infinity, "-5", "1e3", "", null, undefined, {}, [], "0x10"]) {
    assert.throws(() => g.charge(bad), SpendCapError, `accepted ${String(bad)}`);
  }
  assert.equal(g.spent(), 0n);
  // a negative charge must never be usable to "make room"
  g.charge(100n); g.charge(100n); g.charge(100n);
  assert.throws(() => g.charge(-100n));
  assert.throws(() => g.charge(1n));
});

test("caps themselves are validated: zero/negative caps or perCall > perRun refuse to build", () => {
  assert.throws(() => createSpendGuard({ perCall: 0n, perRun: 10n }));
  assert.throws(() => createSpendGuard({ perCall: 10n, perRun: -1n }));
  assert.throws(() => createSpendGuard({ perCall: 20n, perRun: 10n }));
  assert.throws(() => createSpendGuard({}));
});

test("the guard object cannot be patched to raise its cap or reset spent", () => {
  const g = guard(100n, 100n);
  g.charge(100n);
  assert.throws(() => { g.perRun = 10_000n; }, TypeError);
  assert.throws(() => { g.spent = () => 0n; }, TypeError);
  assert.throws(() => g.charge(1n));
});

test("refund: only for a real receipt, only once (double-refund mutation)", () => {
  const g = guard(100n, 100n);
  const r = g.charge(100n);
  assert.equal(g.refund(r), 100n);
  assert.equal(g.spent(), 0n);
  assert.throws(() => g.refund(r), /already refunded/);
  assert.throws(() => g.refund({ id: 0, amount: 100n }), /unknown receipt/, "a forged receipt must not refund");
  assert.equal(g.spent(), 0n);
});

test("concurrent calls: 50 parallel charges against a cap of 10 -> exactly 10 succeed", async () => {
  const g = guard(1n, 10n);
  const results = await Promise.allSettled(Array.from({ length: 50 }, async () => { await null; return g.charge(1n); }));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 10);
  assert.equal(g.spent(), 10n);
});

test("concurrent DeepSeek calls share one guard: requests over the cap are never sent", async () => {
  const calls = [];
  const body = { messages: [{ role: "user", content: "x".repeat(300) }], max_tokens: 100 };
  const per = estimateMicro(body);
  const g = createSpendGuard({ perCall: per, perRun: per * 3n, label: "t" });
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => deepseekChat(body, { key: "k", fetchImpl: okFetch(calls), guard: g })));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
  assert.equal(calls.length, 3, "refused calls must not reach the network");
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason instanceof SpendCapError));
});

test("DeepSeek: estimate over-counts the actual bill, and an unbilled 401 is refunded", async () => {
  const body = { messages: [{ role: "user", content: "a".repeat(3000) }], max_tokens: 200 };
  assert.ok(estimateMicro(body) >= actualMicro({ prompt_cache_miss_tokens: 1000, completion_tokens: 200 }));
  const g = guard(100_000n, 100_000n);
  const deny = async () => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 });
  await assert.rejects(deepseekChat(body, { key: "k", fetchImpl: deny, guard: g }), /DeepSeek 401/);
  assert.equal(g.spent(), 0n);
  const boom = async () => new Response("{}", { status: 500 });
  await assert.rejects(deepseekChat(body, { key: "k", fetchImpl: boom, guard: g }));
  assert.ok(g.spent() > 0n, "a 500 may have been billed: keep the charge (fail closed)");
});

test("DeepSeek request is OpenAI-compatible and the key only goes in the Authorization header", async () => {
  let seen;
  const f = async (url, init) => { seen = { url, init }; return okFetch([])(url, init); };
  const { cost } = await deepseekChat({ messages: [{ role: "user", content: "hi" }], max_tokens: 10 }, { key: "sk-test", fetchImpl: f, guard: guard(100_000n, 100_000n) });
  assert.match(seen.url, /^https:\/\/api\.deepseek\.com\/chat\/completions$/);
  assert.equal(seen.init.headers.authorization, "Bearer sk-test");
  assert.ok(!seen.init.body.includes("sk-test"));
  assert.equal(typeof cost.usd, "number");
});

test("second code path: verdict() on SERV and on DeepSeek charges the same guard", async () => {
  const g = createSpendGuard({ perCall: 20_000n, perRun: 20_000n, label: "t" });
  g.charge(20_000n - 1n); // leave 1 micro-USD: less than any SERV or DeepSeek call
  const calls = [];
  await assert.rejects(verdict("contest text ".repeat(10), { key: "serv-key", fetchImpl: okFetch(calls), guard: g }), SpendCapError);
  const prev = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = "ds-key";
  try {
    await assert.rejects(verdict("contest text ".repeat(10), { provider: "deepseek", fetchImpl: okFetch(calls), guard: g }), SpendCapError);
  } finally {
    if (prev === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prev;
  }
  assert.equal(calls.length, 0);
});

test("provider choice: LLM_PROVIDER=deepseek forces DeepSeek even with a SERV key", () => {
  assert.equal(verdictProvider({ provider: "deepseek", servKey: "s", deepseekKey: "d" }), "deepseek");
  assert.equal(verdictProvider({ provider: "deepseek", servKey: "s", deepseekKey: undefined }), null);
  assert.equal(verdictProvider({ provider: "agent402", servKey: "s", deepseekKey: "d" }), "serv");
  assert.equal(verdictProvider({ provider: undefined, servKey: undefined, deepseekKey: "d" }), "deepseek");
});

const NET = "eip155:42220", USDC = "0xceba9300f2b948710d2653dd7b07f33a8b32118c", BUYPAY = "0x20faaca5f980e29639a0fcc6dca6988e18ed333b";
const offer = (amount, payTo = BUYPAY) => ({ network: NET, asset: USDC, payTo, amount: String(amount) });

test("x402 selector: every accepted quote is charged; over-cap, unknown payee and negative quotes are refused", () => {
  const g = createSpendGuard({ perCall: 20_000n, perRun: 25_000n, label: "t" });
  const pick = paymentSelector({ network: NET, asset: USDC, guard: g });
  assert.equal(pick(2, [offer(20_000)]).amount, "20000");
  assert.throws(() => pick(2, [offer(5_001)]), SpendCapError, "20000 + 5001 > 25000");
  assert.equal(pick(2, [offer(5_000)]).amount, "5000");
  assert.throws(() => pick(2, [offer(1, "0x000000000000000000000000000000000000dead")]), /unknown payee/);
  assert.throws(() => pick(2, [offer(-1)]), SpendCapError);
  assert.equal(g.spent(), 25_000n);
});

test("buy session: x402 payments and the DeepSeek reading step draw on ONE run budget", async () => {
  const g = createSpendGuard({ perCall: 20_000n, perRun: 20_000n, label: "run" });
  const calls = [];
  const s = createBuySession({ sandbox: false, privateKey: generatePrivateKey(), guard: g, llmProvider: "deepseek", fetchImpl: okFetch(calls) });
  const prev = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = "ds-key";
  try {
    const first = await s.chat([{ role: "user", content: "read these posts" }], 100);
    assert.equal(first.receipt.provider, "deepseek");
    assert.ok(s.spentAtomic() > 0n);
    // spend the rest of the run through the x402 path, then the model path must be refused
    const pick = paymentSelector({ network: NET, asset: USDC, guard: s.guard });
    pick(2, [offer(g.remaining())]);
    await assert.rejects(s.chat([{ role: "user", content: "again" }], 100), SpendCapError);
    assert.equal(calls.length, 1);
  } finally {
    if (prev === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prev;
  }
});

test("toMicro accepts only integer micro-USD", () => {
  assert.equal(toMicro("10000"), 10_000n);
  assert.equal(toMicro(5), 5n);
  assert.throws(() => toMicro(0.01));
});

test("model guard is per clock hour: a long-lived server pauses at the cap, then recovers", async () => {
  const { modelGuard } = await import("../lib/llm.js");
  const t0 = Date.UTC(2026, 0, 1, 10, 5);
  const g = modelGuard(t0);
  while (g.remaining() >= 20_000n) g.charge(20_000n);
  assert.throws(() => modelGuard(t0 + 60_000).charge(20_000n), SpendCapError, "same hour: refused");
  assert.equal(modelGuard(t0 + 3_600_000).spent(), 0n, "next hour: fresh budget");
});

test("DeepSeek estimate counts CJK / emoji text at 2 tokens per character", () => {
  const ascii = estimateMicro({ messages: [{ content: "a".repeat(3000) }], max_tokens: 1 });
  const cjk = estimateMicro({ messages: [{ content: "比".repeat(3000) }], max_tokens: 1 });
  assert.ok(cjk >= ascii * 5n, `${cjk} vs ${ascii}`);
});
