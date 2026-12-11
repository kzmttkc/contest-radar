import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decide, RULES } from "../lib/verdict.js";

const ex = JSON.parse(readFileSync(new URL("../web/src/example-verdict.json", import.meta.url), "utf8"));

test("first-screen example verdict is exactly what decide() returns for its recorded checks", () => {
  assert.deepEqual(ex.result, decide(ex.raw, ex.text));
});

test("first-screen example: one check per rule, every quote is found in the post text", () => {
  assert.deepEqual(ex.raw.checks.map((c) => c.id), RULES.map((r) => r.id));
  for (const c of ex.result.checks) assert.ok(c.grounded, `${c.id} evidence not in text`);
});

test("first-screen example names a real feed contest and a builder story", () => {
  assert.match(ex.contest.url, /^https:\/\/poidh\.xyz\/base\/bounty\/\d+$/);
  assert.equal(ex.builder.story.length, 2);
  assert.ok(ex.text.includes("Deadline: December 30, 2026"));
});
