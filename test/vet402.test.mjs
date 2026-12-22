import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { checkBeforePay, resetVet402Cache, Vet402BlockError } from "../lib/vet402.js";
import { createBuySession } from "../lib/buy.js";
import { BUY } from "../lib/config.js";

beforeEach(() => {
  resetVet402Cache();
});

// Any 32 byte value works. This wallet never holds funds and the test never reaches a chain.
const TEST_KEY = "0x" + "11".repeat(32);
const VET_BASE = "https://vet402.test/api/v1";
const VET_KEY = "test-key";
const SELLER = BUY.xSearch.url;
const HOUR_MS = 60 * 60 * 1000;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function envWith(base = VET_BASE) {
  return { VET402_API_KEY: VET_KEY, VET402_BASE_URL: base };
}

function assertBearer(init) {
  assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${VET_KEY}`);
}

function hrefOf(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === "string") return input.url;
  return String(input);
}

function paymentHeader(input) {
  const headers = input?.headers;
  if (!headers || typeof headers.get !== "function") return null;
  return headers.get("payment-signature") || headers.get("x-payment");
}

async function withPaidFetch(env, fetchFn, run, deadline = null) {
  const keys = ["VET402_API_KEY", "VET402_BASE_URL", "VET402_TIMEOUT_MS"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const origFetch = globalThis.fetch;
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, env);
  globalThis.fetch = fetchFn;
  try {
    const session = createBuySession({ privateKey: TEST_KEY, deadline });
    return await run(session);
  } finally {
    globalThis.fetch = origFetch;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test("no key: fetch is not called", async () => {
  let called = false;
  const fetchFn = async () => {
    called = true;
    throw new Error("fetch called");
  };
  const absent = await checkBeforePay("https://seller.example/no-key", "GET", {}, fetchFn);
  const blank = await checkBeforePay("https://seller.example/blank-key", "GET", { VET402_API_KEY: "   " }, fetchFn);
  assert.deepEqual(absent, { checked: false });
  assert.deepEqual(blank, { checked: false });
  assert.equal(called, false);
});

test("ALLOW, WARN, and BLOCK are returned with role=payer and a bearer token", async () => {
  for (const recommendation of ["ALLOW", "WARN", "BLOCK"]) {
    const seller = `https://seller.example/${recommendation}`;
    const id = `res_${recommendation.toLowerCase()}`;
    const calls = [];
    const fetchFn = async (url, init) => {
      calls.push({ url, init });
      assertBearer(init);
      assert.ok(init?.signal);
      if (url.includes("/resolve?")) {
        assert.equal(url, `${VET_BASE}/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
        return json({ resource: { resource_id: id } });
      }
      assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer&network=eip155%3A42220`);
      return json({ recommendation });
    };
    const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
    assert.deepEqual(result, { checked: true, recommendation, resourceId: id });
    assert.equal(calls.length, 2);
  }
});

test("resolve without a resource is not checked", async () => {
  const seller = "https://seller.example/unlisted";
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(url);
    assertBearer(init);
    assert.equal(url, `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
    return json({ endpoints: [] });
  };
  const result = await checkBeforePay(seller, "POST", envWith(), fetchFn);
  assert.deepEqual(result, { checked: false, note: "vet402: url not listed" });
  assert.equal(calls.length, 1);
});

test("a record for another method is not used", async () => {
  const seller = "https://seller.example/method-mismatch";
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(url);
    assertBearer(init);
    return json({
      endpoints: [{ canonical_url: seller, method: "GET" }],
      method_fallback: { matched_method: "GET" },
    });
  };
  const result = await checkBeforePay(seller, "POST", envWith(), fetchFn);
  assert.equal(result.checked, false);
  assert.equal(result.note, "vet402: method mismatch (only GET on record)");
  assert.equal(calls.length, 1);
});

test("HTTP 500 fails open", async () => {
  const seller = "https://seller.example/http-500";
  const fetchFn = async (url, init) => {
    assertBearer(init);
    assert.match(url, /\/resolve\?/);
    return new Response("down", { status: 500 });
  };
  const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  assert.equal(result.checked, false);
  assert.equal(result.note, "vet402: vet402 HTTP 500");
});

test("timeout fails open", async () => {
  const seller = "https://seller.example/timeout";
  const fetchFn = async (_url, init) => {
    assertBearer(init);
    assert.ok(init?.signal);
    assert.equal(init.signal.aborted, false);
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  assert.equal(result.checked, false);
  assert.match(result.note, /^vet402: The operation was aborted due to timeout/);
});

test("second call does not resolve again", async () => {
  const seller = "https://seller.example/cached";
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(url);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer k");
    if (url.includes("/resolve?")) {
      const method = new URL(url).searchParams.get("method");
      return json({ resource: { resource_id: `res_${method}` } });
    }
    assert.match(url, /\/decision\?role=payer&network=eip155%3A42220$/);
    return json({ recommendation: "ALLOW" });
  };
  const env = { VET402_API_KEY: "k", VET402_BASE_URL: `${VET_BASE}/` };
  const first = await checkBeforePay(seller, "GET", env, fetchFn);
  const second = await checkBeforePay(seller, "GET", { ...env, VET402_BASE_URL: VET_BASE }, fetchFn);
  const otherMethod = await checkBeforePay(seller, "POST", env, fetchFn);
  assert.equal(first.resourceId, "res_GET");
  assert.equal(second.resourceId, "res_GET");
  assert.equal(otherMethod.resourceId, "res_POST");
  assert.deepEqual(calls.filter((url) => url.includes("/resolve?")), [
    `${VET_BASE}/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`,
    `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(seller)}`,
  ]);
  assert.equal(calls.filter((url) => url.includes("/decision?")).length, 3);
});

test("lowercase block with surrounding spaces is BLOCK", async () => {
  const seller = "https://seller.example/block-spaces";
  const id = "res_block_spaces";
  const fetchFn = async (url, init) => {
    assertBearer(init);
    if (url.includes("/resolve?")) return json({ resource: { resource_id: id } });
    return json({ recommendation: " block " });
  };
  const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  assert.deepEqual(result, { checked: true, recommendation: "BLOCK", resourceId: id });
});

test("MAYBE is not a decision", async () => {
  const seller = "https://seller.example/maybe";
  const fetchFn = async (url) => {
    if (url.includes("/resolve?")) return json({ resource: { resource_id: "res_maybe" } });
    return json({ recommendation: "MAYBE" });
  };
  const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  assert.deepEqual(result, { checked: false, note: "vet402: unknown recommendation" });
});

test("decision HTTP 500 evicts the id so the next call resolves again", async () => {
  const seller = "https://seller.example/decision-500";
  let decisionStatus = 200;
  const resolves = [];
  const fetchFn = async (url, init) => {
    assertBearer(init);
    if (url.includes("/resolve?")) {
      resolves.push(url);
      return json({ resource: { resource_id: "res_evict" } });
    }
    assert.equal(url, `${VET_BASE}/resources/res_evict/decision?role=payer&network=eip155%3A42220`);
    if (decisionStatus !== 200) return new Response("down", { status: decisionStatus });
    return json({ recommendation: "ALLOW" });
  };
  const env = envWith();
  const ok = await checkBeforePay(seller, "GET", env, fetchFn);
  assert.equal(ok.recommendation, "ALLOW");
  assert.equal(resolves.length, 1);
  decisionStatus = 500;
  const failed = await checkBeforePay(seller, "GET", env, fetchFn);
  assert.equal(failed.checked, false);
  assert.equal(failed.note, "vet402: vet402 HTTP 500");
  assert.equal(resolves.length, 1);
  decisionStatus = 200;
  const again = await checkBeforePay(seller, "GET", env, fetchFn);
  assert.equal(again.recommendation, "ALLOW");
  assert.equal(resolves.length, 2);
});

test("a fetch that ends only when aborted fails open within the short budget", { timeout: 3_000 }, async () => {
  const seller = "https://seller.example/abort-budget";
  const budget = 200;
  const signals = [];
  const fetchFn = (url, init) => {
    signals.push(init?.signal);
    if (url.includes("/resolve?")) return json({ resource: { resource_id: "res_abort" } });
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      const done = () => reject(signal?.reason ?? new Error("aborted"));
      if (!signal) return;
      if (signal.aborted) done();
      else signal.addEventListener("abort", done, { once: true });
    });
  };
  const started = Date.now();
  const result = await checkBeforePay(seller, "GET", { ...envWith(), VET402_TIMEOUT_MS: String(budget) }, fetchFn);
  const elapsed = Date.now() - started;
  assert.equal(result.checked, false);
  assert.match(result.note, /^vet402: /);
  assert.equal(signals.length, 2);
  assert.ok(signals[0]);
  assert.equal(signals[0], signals[1]);
  assert.equal(signals[0].aborted, true);
  assert.ok(elapsed >= 80, `elapsed ${elapsed}ms`);
  assert.ok(elapsed < 1_000, `elapsed ${elapsed}ms`);
});

test("id cache is keyed by API base", async () => {
  const seller = "https://seller.example/base-key";
  const bases = ["https://vet402.test/a/v1", "https://vet402.test/b/v1"];
  const resolves = [];
  const fetchFn = async (url) => {
    if (url.includes("/resolve?")) {
      resolves.push(new URL(url).origin + new URL(url).pathname.replace(/\/resolve$/, ""));
      const id = url.startsWith(bases[0]) ? "res_a" : "res_b";
      return json({ resource: { resource_id: id } });
    }
    return json({ recommendation: "ALLOW" });
  };
  const first = await checkBeforePay(seller, "GET", envWith(bases[0]), fetchFn);
  const again = await checkBeforePay(seller, "GET", envWith(bases[0]), fetchFn);
  const other = await checkBeforePay(seller, "GET", envWith(bases[1]), fetchFn);
  assert.equal(first.resourceId, "res_a");
  assert.equal(again.resourceId, "res_a");
  assert.equal(other.resourceId, "res_b");
  assert.deepEqual(resolves, [bases[0], bases[1]]);
});

test("resolve query encodes the method", async () => {
  const seller = "https://seller.example/encode-method?x=1";
  const method = "A&B";
  let seen;
  const fetchFn = async (url, init) => {
    seen = url;
    assertBearer(init);
    return json({ endpoints: [] });
  };
  const result = await checkBeforePay(seller, method, envWith(), fetchFn);
  assert.equal(seen, `${VET_BASE}/resolve?method=${encodeURIComponent(method)}&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
  assert.equal(result.checked, false);
  assert.equal(result.note, "vet402: url not listed");
});

test("id cache keeps at most 500 entries and drops the oldest", async () => {
  let resolves = 0;
  const fetchFn = async (url) => {
    if (url.includes("/resolve?")) {
      resolves += 1;
      return json({ resource: { resource_id: `res_${resolves}` } });
    }
    return json({ recommendation: "WARN" });
  };
  const env = envWith();
  for (let i = 0; i < 500; i++) {
    await checkBeforePay(`https://seller.example/cap/${i}`, "GET", env, fetchFn);
  }
  assert.equal(resolves, 500);
  const still = await checkBeforePay("https://seller.example/cap/0", "GET", env, fetchFn);
  assert.equal(still.checked, true);
  assert.equal(resolves, 500);
  await checkBeforePay("https://seller.example/cap/500", "GET", env, fetchFn);
  assert.equal(resolves, 501);
  await checkBeforePay("https://seller.example/cap/0", "GET", env, fetchFn);
  assert.equal(resolves, 502);
});

test("an out-of-range VET402_TIMEOUT_MS fails open and does not throw", async () => {
  const result = await checkBeforePay(
    "https://seller.example/range",
    "GET",
    { VET402_API_KEY: "k", VET402_TIMEOUT_MS: "1e20" },
    async () => new Response("{}"),
  );
  assert.equal(result.checked, false);
});

test("bad VET402_TIMEOUT_MS values stay at 5 seconds", async () => {
  const bad = ["", "0", "-1", "abc", "1e20", "6000"];
  const seen = [];
  const orig = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    seen.push(ms);
    return orig.call(AbortSignal, ms);
  };
  try {
    for (const raw of bad) {
      const seller = `https://seller.example/timeout-knob/${encodeURIComponent(raw || "empty")}`;
      const fetchFn = async (url) => {
        if (String(url).includes("/resolve?")) return json({ resource: { resource_id: "res_knob" } });
        return json({ recommendation: "ALLOW" });
      };
      const result = await checkBeforePay(seller, "GET", { ...envWith(), VET402_TIMEOUT_MS: raw }, fetchFn);
      assert.deepEqual(result, { checked: true, recommendation: "ALLOW", resourceId: "res_knob" });
    }
    assert.deepEqual(seen, [5_000, 5_000, 5_000, 5_000, 5_000, 5_000]);
  } finally {
    AbortSignal.timeout = orig;
  }
});

test("an empty or whitespace VET402_BASE_URL uses the default resolve URL", async () => {
  const seller = "https://seller.example/default-base";
  const expected = `https://vet402.com/api/v1/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`;
  for (const base of ["", "   "]) {
    resetVet402Cache();
    const seen = [];
    const fetchFn = async (url) => {
      seen.push(String(url));
      return json({ endpoints: [] });
    };
    const result = await checkBeforePay(seller, "GET", { VET402_API_KEY: VET_KEY, VET402_BASE_URL: base }, fetchFn);
    assert.equal(result.note, "vet402: url not listed");
    assert.deepEqual(seen, [expected]);
  }
});

test("a cached id older than 1 hour is resolved again", async () => {
  const seller = "https://seller.example/cache-old";
  let resolves = 0;
  const fetchFn = async (url) => {
    if (String(url).includes("/resolve?")) {
      resolves += 1;
      return json({ resource: { resource_id: `res_old_${resolves}` } });
    }
    return json({ recommendation: "ALLOW" });
  };
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    const first = await checkBeforePay(seller, "GET", envWith(), fetchFn);
    now += HOUR_MS - 1;
    const young = await checkBeforePay(seller, "GET", envWith(), fetchFn);
    now += 2;
    const second = await checkBeforePay(seller, "GET", envWith(), fetchFn);
    assert.equal(first.resourceId, "res_old_1");
    assert.equal(young.resourceId, "res_old_1");
    assert.equal(second.resourceId, "res_old_2");
    assert.equal(resolves, 2);
  } finally {
    Date.now = realNow;
  }
});

test("no key: a paid call does not ask vet402", async () => {
  const calls = [];
  await withPaidFetch({}, async (input) => {
    const url = hrefOf(input);
    calls.push(url);
    return json({ ok: true });
  }, async (session) => {
    const out = await session.xSearch("rada");
    assert.equal(out.receipt.status, 200);
    assert.equal(calls.includes(SELLER), true);
    assert.equal(calls.some((url) => url.includes("vet402")), false);
  });
});

test("ALLOW and WARN still pay the seller", async () => {
  for (const recommendation of ["ALLOW", "WARN"]) {
    resetVet402Cache();
    const calls = [];
    await withPaidFetch(envWith(), async (input, init) => {
      const url = hrefOf(input);
      calls.push(url);
      if (url.includes("/resolve?")) {
        assert.equal(url, `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(SELLER)}`);
        assertBearer(init);
        return json({ resource: { resource_id: `res_${recommendation}` } });
      }
      if (url.includes("/decision?")) {
        assert.equal(url, `${VET_BASE}/resources/res_${recommendation}/decision?role=payer&network=eip155%3A42220`);
        assertBearer(init);
        return json({ recommendation });
      }
      assert.equal(url, SELLER);
      assert.ok(input instanceof Request);
      assert.equal(input.method, "POST");
      return json({ ok: true });
    }, async (session) => {
      const out = await session.xSearch("rada");
      assert.equal(out.receipt.status, 200);
      assert.equal(out.json.ok, true);
      assert.equal(calls.includes(SELLER), true);
    });
  }
});

test("BLOCK does not pay, sign, or change the spend guard", async () => {
  const id = "res_paid_block";
  const calls = [];
  await withPaidFetch(envWith(), async (input, init) => {
    const url = hrefOf(input);
    calls.push({ url, init, input });
    assertBearer(init);
    if (url.includes("/resolve?")) {
      assert.equal(url, `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(SELLER)}`);
      return json({ resource: { resource_id: id } });
    }
    if (url.includes("/decision?")) {
      assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer&network=eip155%3A42220`);
      return json({ recommendation: "BLOCK" });
    }
    throw new Error(`unexpected fetch ${url}`);
  }, async (session) => {
    const spentBefore = session.spentAtomic();
    const leftBefore = session.guard.remaining();
    const receiptsBefore = session.receipts.length;
    await assert.rejects(() => session.xSearch("rada"), (err) => {
      assert.ok(err instanceof Vet402BlockError);
      assert.equal(err.url, SELLER);
      assert.equal(err.resourceId, id);
      assert.equal(err.message, `vet402 BLOCK: ${SELLER} refused before payment (resource ${id})`);
      return true;
    });
    assert.equal(session.spentAtomic(), spentBefore);
    assert.equal(session.guard.remaining(), leftBefore);
    assert.equal(session.receipts.length, receiptsBefore);
    assert.equal(calls.some((call) => call.url === SELLER), false);
    assert.equal(calls.some((call) => paymentHeader(call.input)), false);
    assert.equal(calls.filter((call) => call.url.includes("/resolve?")).length, 1);
  });
});

test("a missing resource, HTTP 500, or a timeout still pays and does not throw", async () => {
  const cases = [
    { name: "unlisted", respond: () => json({ endpoints: [] }) },
    { name: "http-500", respond: () => new Response("down", { status: 500 }) },
    {
      name: "timeout",
      respond: () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    },
  ];
  for (const item of cases) {
    resetVet402Cache();
    const calls = [];
    await withPaidFetch(envWith(), async (input, init) => {
      const url = hrefOf(input);
      calls.push(url);
      if (url.includes("vet402.test")) {
        assertBearer(init);
        assert.match(url, /\/resolve\?method=POST/);
        assert.equal(new URL(url).searchParams.get("q"), SELLER);
        return item.respond();
      }
      assert.equal(url, SELLER);
      assert.ok(input instanceof Request);
      assert.equal(input.method, "POST");
      assert.equal(paymentHeader(input), null);
      return json({ ok: true });
    }, async (session) => {
      const out = await session.xSearch("rada");
      assert.equal(out.receipt.status, 200, item.name);
      assert.equal(calls.includes(SELLER), true, item.name);
    });
  }
});

// Settles only when the passed signal is aborted. A check that ignores the signal never returns.
function hangUnlessAborted(_url, init) {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    const done = () => reject(signal?.reason ?? new DOMException("This operation was aborted", "AbortError"));
    if (signal?.aborted) {
      done();
      return;
    }
    if (signal) signal.addEventListener("abort", done, { once: true });
  });
}

test("an already aborted outer signal fails open and the payer continues", { timeout: 3_000 }, async () => {
  const controller = new AbortController();
  controller.abort();
  const started = Date.now();
  const result = await checkBeforePay(
    "https://seller.example/outer-abort",
    "GET",
    envWith(),
    hangUnlessAborted,
    controller.signal,
  );
  const elapsed = Date.now() - started;
  assert.equal(result.checked, false);
  assert.equal(result.recommendation, undefined);
  assert.ok(elapsed < 1_000, `elapsed ${elapsed}ms`);

  const calls = [];
  await withPaidFetch(envWith(), async (input, init) => {
    const url = hrefOf(input);
    calls.push(url);
    if (url.includes("vet402.test")) return hangUnlessAborted(url, init);
    assert.equal(url, SELLER);
    assert.ok(input instanceof Request);
    assert.equal(input.method, "POST");
    return json({ ok: true });
  }, async (session) => {
    const payStarted = Date.now();
    const out = await session.xSearch("rada");
    const payElapsed = Date.now() - payStarted;
    assert.equal(out.receipt.status, 200);
    assert.equal(out.json.ok, true);
    assert.equal(calls.includes(SELLER), true);
    assert.ok(payElapsed < 1_000, `elapsed ${payElapsed}ms`);
  }, controller.signal);
});

test("a resource id with a slash is encoded in the decision URL", async () => {
  const seller = "https://seller.example/slash-id";
  const id = "org/res";
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push(String(url));
    assertBearer(init);
    if (String(url).includes("/resolve?")) return json({ resource: { resource_id: id } });
    return json({ recommendation: "ALLOW" });
  };
  const result = await checkBeforePay(seller, "GET", envWith(), fetchFn);
  assert.deepEqual(result, { checked: true, recommendation: "ALLOW", resourceId: id });
  assert.deepEqual(seen, [
    `${VET_BASE}/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`,
    `${VET_BASE}/resources/${encodeURIComponent(id)}/decision?role=payer&network=eip155%3A42220`,
  ]);
});
