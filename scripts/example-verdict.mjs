// Rebuilds the `result` of the first-screen example verdict (web/src/example-verdict.json) by running the
// hand-filled checks through the same decide() code the live /api/verdict uses. No model call, no network.
import { readFileSync, writeFileSync } from "node:fs";
import { decide } from "../lib/verdict.js";

const path = new URL("../web/src/example-verdict.json", import.meta.url);
const ex = JSON.parse(readFileSync(path, "utf8"));
ex.result = decide(ex.raw, ex.text);
writeFileSync(path, JSON.stringify(ex, null, 2) + "\n");
console.log(`${ex.result.verdict} · ${ex.result.decided_by} · ${ex.result.checks.filter((c) => !c.grounded).length} ungrounded`);
