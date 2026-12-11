#!/usr/bin/env node
// Build the judges' proof table: every README claim -> the file:line, test name or Celo transaction that proves it.
//
// Nothing here is typed in by hand except the claim and WHERE to look:
//   - code proofs give a file and a string; the line number is found in the file now (stale anchor -> build fails)
//   - test proofs give a test file and the exact test title; it must exist (and `npm test` runs it)
//   - tx proofs give a hash; the link is copied verbatim from PROOF.md (a hash not in PROOF.md -> build fails)
// Writes public/judges.json (served at /judges.json, rendered at /judges) and JUDGES.md.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const REPO = "https://github.com/safwaankira/contest-radar";

export const CLAIMS = [
  {
    area: "Verdict",
    claim: "The model reads, plain code decides: hard rules force SKIP and EV is recomputed in code",
    proofs: [
      { code: "lib/verdict.js", find: "export function decide(raw, text)" },
      { test: "test/verdict.test.mjs", name: "hard rule failing forces SKIP whatever the soft rules say" },
      { test: "test/verdict.test.mjs", name: "EV is recomputed by code, not trusted from the model" },
    ],
  },
  {
    area: "Verdict",
    claim: "Every check must quote the contest text; a quote that is not in the text is downgraded to unknown",
    proofs: [{ test: "test/verdict.test.mjs", name: "evidence not in the text is downgraded to unknown" }],
  },
  {
    area: "Verdict",
    claim: "SERV Reasoning request uses prompt guard, shadow agent, Kronos + Multipath and a JSON schema",
    proofs: [
      { code: "lib/verdict.js", find: "export function servRequest(" },
      { test: "test/verdict.test.mjs", name: "request uses SERV features: guard, shadow agent, kronos+multipath, schema" },
    ],
  },
  {
    area: "Spending",
    claim: "Hard per-call and per-run spending cap, enforced in code before any paid request is sent",
    proofs: [
      { code: "lib/spend.js", find: "function charge(amount" },
      { code: "lib/config.js", find: "export const MAX_PER_CALL" },
      { test: "test/spend.test.mjs", name: "cap boundary: spending exactly the cap is allowed, one unit more is refused (off-by-one: > vs >=)" },
      { test: "test/spend.test.mjs", name: "concurrent calls: 50 parallel charges against a cap of 10 -> exactly 10 succeed" },
      { test: "test/spend.test.mjs", name: "buy session: x402 payments and the DeepSeek reading step draw on ONE run budget" },
    ],
  },
  {
    area: "Spending",
    claim: "The agent only ever pays buy and Agent402, in USDC on Celo",
    proofs: [
      { code: "lib/config.js", find: "export const KNOWN_PAYEES" },
      { code: "lib/buy.js", find: "export function paymentSelector(" },
      { test: "test/spend.test.mjs", name: "x402 selector: every accepted quote is charged; over-cap, unknown payee and negative quotes are refused" },
    ],
  },
  {
    area: "Spending",
    claim: "Every model call (DeepSeek or SERV) is charged to the same cap; refused calls never reach the network",
    proofs: [
      { code: "lib/llm.js", find: "export async function deepseekChat(" },
      { test: "test/spend.test.mjs", name: "concurrent DeepSeek calls share one guard: requests over the cap are never sent" },
      { test: "test/spend.test.mjs", name: "second code path: verdict() on SERV and on DeepSeek charges the same guard" },
    ],
  },
  {
    area: "Paid data on Celo",
    claim: "The agent buys X/Reddit search, browser sessions and model reads per call over x402 (first daily run, 3 Nov 2026)",
    proofs: [
      { tx: "0xef67c7b56945f7ca368dd0a31679bc39e857841b0aa2141c5dceb150c890bf30", label: "buy: Reddit search $0.005" },
      { tx: "0x94cf90170b7eb82b6bf89b70a6fe33a226ed2710663087b003735d4347942777", label: "Agent402: model read $0.0049" },
      { tx: "0xed755eaafbcb6fc39ccdccf708f1c775f1e8136ff8a28bb2c17869c3a3725075", label: "buy: browser session $0.0048" },
      { doc: "PROOF.md", find: "## Every paid call" },
    ],
  },
  {
    area: "Paid data on Celo",
    claim: "buy's Cencori route charged $0.01 and then failed upstream (reported to buy)",
    proofs: [{ tx: "0xe3525a10d78a865c458ba2e984a6be4b3fe6aef485ec757d48fe0594dddcedad", label: "charged-then-failed call" }],
  },
  {
    area: "Selling",
    claim: "Personal scans are sold over x402 and self-settled by the agent with its attribution tag",
    proofs: [
      { code: "lib/seller.js", find: "export async function settlePayment(" },
      { test: "test/seller.test.mjs", name: "rejects a lower amount, another recipient, or an unknown token before touching the chain" },
      { tx: "0x1c33cb15e5c300008c75f536e0e7d3975ab9c37221ad904ed97d2d7b2c0a563e", label: "scan sale settlement (our own test wallet)" },
    ],
  },
  {
    area: "Onchain identity",
    claim: "ERC-8004 agentId 10034 on Celo",
    proofs: [
      { tx: "0x62b225b16d2e7bce4a2b4dfb8d7c59e2f9c8a5e00d23dfe30bc848f1f16d19b7", label: "registration" },
      { code: "lib/config.js", find: "export const IDENTITY_REGISTRY" },
    ],
  },
  {
    area: "Onchain identity",
    claim: "Every agent transaction carries ERC-8021 tag celo_683ee8609385 and pays gas in USDC (fee abstraction)",
    proofs: [
      { code: "lib/config.js", find: "export const ATTRIBUTION_TAG" },
      { code: "lib/chain.js", find: "concat([data, TAG_SUFFIX]), feeCurrency: FEE_CURRENCY" },
    ],
  },
  {
    area: "Onchain identity",
    claim: "The daily feed is anchored: keccak256(feed/latest.json) as calldata of a tagged self-transaction",
    proofs: [
      { code: "scripts/daily.js", find: "const digest = keccak256(" },
      // PROOF.md keeps only recent anchors, so use whichever anchor is newest in the current PROOF.md.
      { latestAnchor: true },
    ],
  },
  {
    area: "Ranking",
    claim: "Scoring is plain code; scams asking for keys or seed phrases are scored avoid and dropped",
    proofs: [
      { code: "scripts/scoring.mjs", find: "seed phrase|mnemonic" },
      { test: "test/rank.test.mjs", name: "scams are scored as avoid and dropped" },
      { test: "test/rank.test.mjs", name: "closed opportunities are dropped" },
    ],
  },
  {
    area: "Ranking",
    claim: "Rules pages are read in one browser session and can update deadline/prize or drop a closed contest",
    proofs: [
      { code: "lib/rules.js", find: "export function applyRules(" },
      { test: "test/rules.test.mjs", name: "rules page updates deadline and prize, drops closed contests, ignores non-rules pages" },
      { test: "test/rules.test.mjs", name: "checkRules reads pages in one browser session, closes it, and applies the model's reading" },
    ],
  },
  {
    area: "Gate parser",
    claim: "Contest text -> Type, Gate, ISO deadline with timezone, prize, eligibility; rules decide, a model may only explain",
    proofs: [
      { code: "lib/gate.js", find: "export function parseGate(" },
      { test: "test/gate.test.mjs", name: "a model may explain but cannot change a field" },
      { test: "test/gate.test.mjs", name: "vague teaser: everything unknown rather than guessed" },
    ],
  },
  {
    area: "MCP",
    claim: "Stdio MCP server with search_bounties, get_bounty, scan_contests, contest_verdict and contest_gate",
    proofs: [
      { code: "scripts/mcp-server.mjs", find: "export const tools = [" },
      { test: "test/mcp-server.test.mjs", name: "tools list exposes bounty search and lookup tools" },
      { test: "test/mcp-server.test.mjs", name: "contest_gate parses text locally with no network" },
    ],
  },
];

// Measured, not hoped. Numbers come from PROOF.md (parsed below) or from this repo's tests.
const n = (k, word) => `${k} ${word}${k === 1 ? "" : "s"}`;
export const LIMITS = [
  (p) => `Independent paying users: ${p.independent}. PROOF.md lists ${n(p.scanSales, "paid scan")}${p.independent === 0 && p.scanSales ? ", none of them from an independent buyer (PROOF.md marks each payer)" : ""}.`,
  (p) => `Paid calls in PROOF.md: ${p.paidCalls} (${p.paidUsd}) over ${n(p.days, "day")}. They are the agent's own daily runs and test runs buying data, not demand from users.`,
  () => "A personal scan sells for $0.01 and costs the agent about $0.014 in buy + Agent402 calls (README), so each sale loses money at launch price.",
  () => "The spending cap is in-process (lib/spend.js), not a contract. Each daily run has its own cap, and each server process has its own model cap per clock hour, which a restart resets. The total across many serverless instances is not capped. The wallet float is kept small on purpose.",
  () => "The DeepSeek cost is a worst-case estimate made before the call, then the usage-based cost reported after it. DeepSeek bills off-chain, so those calls have no onchain receipt.",
  () => "The gate parser is regular expressions tested on 10 hand-written sample texts (test/gate.test.mjs). It has not been measured against a labelled set of real contests. Its region list knows about 50 place names, and anything else comes back unknown.",
  () => "Verdict tests use recorded or mocked model replies. This repo has no committed accuracy measurement of live verdicts.",
  () => "The README claim of 17 tracked results and 1 win comes from the builder's private tracker and can't be checked from this repo.",
];

const lineOf = (file, find) => {
  const lines = readFileSync(file, "utf8").split("\n");
  const i = lines.findIndex((l) => l.includes(find));
  if (i < 0) throw new Error(`judges: "${find}" not found in ${file}; update the claim's anchor`);
  return i + 1;
};

export function proofSummary(md) {
  const row = (name) => new RegExp(`^\\|\\s*${name}[^|]*\\|[^|]*\\|\\s*(\\d+)\\s*\\|\\s*\\$([\\d.]+)\\s*\\|\\s*(\\d+)\\s*\\|`, "m").exec(md);
  const buy = row("buy gateway"), a402 = row("Agent402");
  const sales = /(\d+) paid scan\(s\) from (\d+) wallet\(s\); \*\*(\d+) independent user/.exec(md);
  const generated = /^Generated (.+?) from the chain/m.exec(md)?.[1] ?? null;
  const calls = (buy ? +buy[1] : 0) + (a402 ? +a402[1] : 0);
  const usd = (buy ? +buy[2] : 0) + (a402 ? +a402[2] : 0);
  return {
    generated,
    paidCalls: calls,
    paidUsd: `$${usd.toFixed(3)}`,
    days: Math.max(buy ? +buy[3] : 0, a402 ? +a402[3] : 0),
    scanSales: sales ? +sales[1] : 0,
    independent: sales ? +sales[3] : 0,
    agentWallet: /\*\*Agent wallet[^*]*\*\* \[`(0x[0-9a-f]{40})`\]\((https:[^)]+)\)/i.exec(md)?.slice(1, 3) ?? null,
  };
}

export function buildJudges({ readme = readFileSync("README.md", "utf8"), proof = readFileSync("PROOF.md", "utf8") } = {}) {
  const summary = proofSummary(proof);
  const claims = CLAIMS.map((c) => ({
    area: c.area,
    claim: c.claim,
    proofs: c.proofs.map((p) => {
      if (p.code || p.doc) {
        const file = p.code || p.doc;
        const line = lineOf(file, p.find);
        return { kind: p.code ? "code" : "doc", label: `${file}:${line}`, href: `${REPO}/blob/main/${file}#L${line}` };
      }
      if (p.test) {
        const src = readFileSync(p.test, "utf8");
        if (!src.includes(`test("${p.name}"`) && !src.includes(`test('${p.name}'`)) throw new Error(`judges: test "${p.name}" not found in ${p.test}`);
        const line = lineOf(p.test, p.name);
        return { kind: "test", label: `${p.test}:${line}`, name: p.name, href: `${REPO}/blob/main/${p.test}#L${line}` };
      }
      if (p.tx) {
        const m = new RegExp(`\\((https://[^)\\s]*${p.tx})\\)`, "i").exec(proof);
        if (!m) throw new Error(`judges: tx ${p.tx} has no link in PROOF.md; never invent one`);
        return { kind: "tx", label: `${p.label} · ${p.tx.slice(0, 10)}…`, href: m[1], hash: p.tx };
      }
      if (p.latestAnchor) {
        const sec = proof.split(/^## Daily onchain anchors/m)[1] || "";
        const m = /^- ([^:]+:\d\d[^:]*): \[[^\]]*\]\((https:\/\/[^)\s]*\/tx\/(0x[0-9a-f]{64}))\)/im.exec(sec);
        if (!m) throw new Error("judges: no anchor link in PROOF.md's Daily onchain anchors section");
        return { kind: "tx", label: `latest anchor, ${m[1].trim()} · ${m[3].slice(0, 10)}…`, href: m[2], hash: m[3] };
      }
      throw new Error("judges: unknown proof kind");
    }),
  }));
  return { generated_from: { proof_md: summary.generated, readme: "README.md" }, summary, claims, limits: LIMITS.map((f) => f(summary)) };
}

export function toMarkdown(j) {
  const out = ["# Contest Radar: claims and proof", "", `Every claim in the README, with the code line, test or Celo transaction that proves it. Built by \`npm run judges\` from PROOF.md (generated ${j.generated_from.proof_md}) and the source tree; line numbers are looked up, not typed. Live page: /judges`, "", "| Area | Claim | Proof |", "|---|---|---|"];
  for (const c of j.claims) out.push(`| ${c.area} | ${c.claim} | ${c.proofs.map((p) => (p.kind === "test" ? `test [\`${p.name}\`](${p.href.replace(REPO + "/blob/main/", "")})` : `[${p.label}](${p.kind === "tx" ? p.href : p.href.replace(REPO + "/blob/main/", "")})`)).join("<br>")} |`);
  out.push("", "## Known limits", "", ...j.limits.map((l) => `- ${l}`), "");
  return out.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const j = buildJudges();
  writeFileSync("public/judges.json", JSON.stringify(j, null, 2) + "\n");
  writeFileSync("JUDGES.md", toMarkdown(j));
  console.log(`judges: ${j.claims.length} claims, ${j.claims.reduce((n, c) => n + c.proofs.length, 0)} proofs -> public/judges.json, JUDGES.md`);
}
