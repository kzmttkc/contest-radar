// The /judges proof table: every proof must resolve to a real line, a real test, or a tx link already in PROOF.md.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildJudges, CLAIMS, proofSummary, toMarkdown } from "../scripts/judges.mjs";

const proof = readFileSync("PROOF.md", "utf8");

test("judges table builds: every code anchor and test title resolves", () => {
  const j = buildJudges();
  assert.equal(j.claims.length, CLAIMS.length);
  for (const c of j.claims) assert.ok(c.proofs.length > 0, c.claim);
});

test("every tx link on the judges page is copied from PROOF.md, never invented", () => {
  const j = buildJudges();
  const txs = j.claims.flatMap((c) => c.proofs).filter((p) => p.kind === "tx");
  assert.ok(txs.length >= 5);
  for (const t of txs) assert.ok(proof.includes(`(${t.href})`), t.href);
});

test("a tx hash that is not in PROOF.md fails the build", () => {
  const fake = "0x" + "ab".repeat(32);
  assert.throws(() => buildJudges({ proof: proof.replaceAll(/0x62b225b16d2e7bce4a2b4dfb8d7c59e2f9c8a5e00d23dfe30bc848f1f16d19b7/g, fake), readme: "" }), /never invent/);
});

test("known limits are measured from PROOF.md", () => {
  const s = proofSummary(proof);
  assert.equal(typeof s.paidCalls, "number");
  assert.ok(s.paidCalls > 0);
  const md = toMarkdown(buildJudges());
  assert.match(md, /## Known limits/);
  assert.match(md, new RegExp(`Independent paying users: ${s.independent}`));
});
