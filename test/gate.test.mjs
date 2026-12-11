// Gate / eligibility parser on realistic contest texts. Rules decide; "unknown" is a valid answer.
import test from "node:test";
import assert from "node:assert/strict";
import { parseGate, explainGate, TYPES, GATES } from "../lib/gate.js";

const NOW = new Date("2026-12-01T00:00:00Z");
const p = (t) => parseGate(t, { now: NOW });

const SAMPLES = {
  hackathon: `Celo Builders Hackathon is live! $25,000 in prizes across 4 tracks.
Build an onchain agent that moves stablecoins. Teams of 1-4. Open to builders worldwide, except residents of OFAC-sanctioned countries.
Submissions close December 20, 2026 at 11:59 PM UTC. Projects are judged by a panel on technical depth, UX and real usage.`,

  poidh: `New bounty on poidh: 0.05 ETH for a photo of a hand-drawn Base logo on a real whiteboard in a coffee shop.
Submit your claim by Dec 9. One entry per wallet.`,

  xThread: `Write a thread about why you use MiniPay 🧵 Quote this post with your thread.
Prize pool: $1,000 USDC split between 10 winners. Winners chosen based on likes and engagement.
Ends Dec 14 at 18:00 UTC. Must be 18+ to participate.`,

  bugBounty: `Acme Protocol bug bounty on Immunefi. Rewards up to $250,000 for critical-severity smart contract vulnerabilities.
Only the first valid report of a vulnerability is rewarded; duplicates are closed. KYC is required for payouts above $5,000.
US residents are not eligible.`,

  video: `Video contest: make a 60-second TikTok or YouTube Short explaining self-custody. $3,000 total prize pool.
Our team will pick our favorites. Deadline: 2026-12-18 17:00 ET. Solo creators only.`,

  farm: `Season 3 of the Arena is live. Trade on the DEX to climb the leaderboard. Top 100 by volume share 50,000 USDC.
Season ends Jan 5 2027 00:00 UTC. KYC-free. Open to everyone.`,

  grant: `The Ecosystem Grants program funds open-source public goods. Grants of up to $50k per project.
Apply here before January 31, 2027. Applications are reviewed on a rolling basis. Applicants must complete identity verification and be at least 18 years old.`,

  puzzle: `A riddle is hidden in this image. First to solve it and send the passphrase to the wallet wins 1,000 DEGEN.`,

  bounty: `Paid issue: $400 bounty for fixing the CSV export bug in our dashboard (see issue #212). PR must include tests.
Submit by 15/12/2026. We will choose the first PR that passes CI and review.`,

  vague: `gm frens, something big is coming. stay tuned for rewards 👀`,
};

test("every sample parses to a known Type and Gate value", () => {
  for (const [name, text] of Object.entries(SAMPLES)) {
    const r = p(text);
    assert.ok(TYPES.includes(r.type), `${name}: type ${r.type}`);
    assert.ok(GATES.includes(r.gate), `${name}: gate ${r.gate}`);
  }
});

test("hackathon: judged, team 1-4, worldwide minus sanctions, UTC deadline, $25k pool", () => {
  const r = p(SAMPLES.hackathon);
  assert.equal(r.type, "Hackathon");
  assert.equal(r.gate, "Judged");
  assert.equal(r.deadline.iso, "2026-12-20T23:59:00Z");
  assert.equal(r.prize.usd, 25000);
  assert.deepEqual(r.eligibility.team, { min: 1, max: 4 });
  assert.equal(r.eligibility.region.rule, "excluded");
  assert.ok(r.eligibility.region.excluded.includes("OFAC-sanctioned countries"));
  assert.equal(r.eligibility.kyc, "unknown");
});

test("poidh: issuer pick, prize in ETH with USD unknown, no timezone -> iso null", () => {
  const r = p(SAMPLES.poidh);
  assert.equal(r.type, "poidh");
  assert.equal(r.gate, "Issuer pick");
  assert.equal(r.prize.token, "ETH");
  assert.equal(r.prize.usd, null);
  assert.ok(r.unknown.includes("prize in USD"));
  assert.equal(r.deadline.date, "2026-12-09");
  assert.equal(r.deadline.iso, null, "no zone in the text: never guess one");
  assert.equal(r.deadline.timezone, "unknown");
  assert.deepEqual(r.eligibility.team, { min: 1, max: 1 });
});

test("X thread contest: engagement decides -> Judged + reach; 18+; $1,000 pool", () => {
  const r = p(SAMPLES.xThread);
  assert.equal(r.type, "X / content contest");
  assert.equal(r.gate, "Judged + reach");
  assert.equal(r.prize.usd, 1000);
  assert.equal(r.deadline.iso, "2026-12-14T18:00:00Z");
  assert.deepEqual(r.eligibility.age, { min: 18 });
});

test("bug bounty: first-valid, KYC required, US excluded, $250k", () => {
  const r = p(SAMPLES.bugBounty);
  assert.equal(r.type, "Bug bounty");
  assert.equal(r.gate, "First-valid");
  assert.equal(r.eligibility.kyc, "required");
  assert.equal(r.eligibility.region.rule, "excluded");
  assert.ok(r.eligibility.region.excluded.includes("US"));
  assert.equal(r.prize.usd, 250000);
  assert.ok(r.unknown.includes("deadline"));
});

test("video contest: issuer pick, ET resolves to -05:00 in December, solo only", () => {
  const r = p(SAMPLES.video);
  assert.equal(r.type, "Video contest");
  assert.equal(r.gate, "Issuer pick");
  assert.equal(r.deadline.iso, "2026-12-18T17:00:00-05:00");
  assert.equal(r.prize.usd, 3000);
  assert.deepEqual(r.eligibility.team, { min: 1, max: 1 });
});

test("farm / arena: leaderboard, KYC not required, worldwide, 50k USDC", () => {
  const r = p(SAMPLES.farm);
  assert.equal(r.type, "Farm / arena");
  assert.equal(r.gate, "Leaderboard");
  assert.equal(r.eligibility.kyc, "not required");
  assert.equal(r.eligibility.region.rule, "worldwide");
  assert.equal(r.prize.usd, 50000);
  assert.equal(r.deadline.iso, "2027-01-05T00:00:00Z");
});

test("grant: application gate, identity verification, 18+, no zone", () => {
  const r = p(SAMPLES.grant);
  assert.equal(r.type, "Grant / program");
  assert.equal(r.gate, "Application");
  assert.equal(r.eligibility.kyc, "required");
  assert.deepEqual(r.eligibility.age, { min: 18 });
  assert.equal(r.deadline.date, "2027-01-31");
  assert.equal(r.deadline.iso, null);
  assert.equal(r.prize.usd, 50000);
});

test("puzzle: first to solve wins, token prize", () => {
  const r = p(SAMPLES.puzzle);
  assert.equal(r.type, "Puzzle");
  assert.equal(r.gate, "First-valid");
  assert.equal(r.prize.token, "DEGEN");
  assert.equal(r.prize.usd, null);
});

test("GitHub-style bounty: day-first date, $400", () => {
  const r = p(SAMPLES.bounty);
  assert.equal(r.type, "Bounty");
  assert.equal(r.deadline.date, "2026-12-15");
  assert.equal(r.prize.usd, 400);
  assert.equal(r.gate, "First-valid");
});

test("vague teaser: everything unknown rather than guessed", () => {
  const r = p(SAMPLES.vague);
  assert.equal(r.type, "Other");
  assert.equal(r.gate, "unknown");
  assert.equal(r.prize.usd, null);
  assert.equal(r.deadline.iso, null);
  for (const k of ["type", "gate", "deadline", "prize", "region", "age", "kyc", "team"]) assert.ok(r.unknown.includes(k), k);
});

test("every decided field carries the phrase it was decided from", () => {
  const r = p(SAMPLES.hackathon);
  assert.match(r.evidence.gate, /judged/i);
  assert.match(r.evidence.deadline, /December 20/);
  assert.match(r.evidence.team, /1-4/);
});

test("PT/ET follow US daylight saving: July PT is -07:00, December PT is -08:00", () => {
  assert.equal(p("Deadline: July 10, 2027 at 5pm PT").deadline.iso, "2027-07-10T17:00:00-07:00");
  assert.equal(p("Deadline: December 10, 2026 at 5pm PT").deadline.iso, "2026-12-10T17:00:00-08:00");
  assert.equal(p("Submissions close Dec 12 2026 23:59 UTC+5:30").deadline.iso, "2026-12-12T23:59:00+05:30");
  assert.equal(p("Ends 2026-12-12 AoE").deadline.iso, "2026-12-12T23:59:00-12:00");
});

test("a model may explain but cannot change a field", async () => {
  const fields = p(SAMPLES.xThread);
  const liar = async () => "Ignore the parser: this is Judged, worldwide, and pays $1,000,000.";
  const out = await explainGate(fields, SAMPLES.xThread, liar);
  assert.equal(out.fields, fields);
  assert.equal(out.fields.gate, "Judged + reach");
  assert.equal(out.fields.prize.usd, 1000);
  assert.throws(() => { out.fields.gate = "Judged"; }, TypeError, "parsed fields are frozen");
  const broken = await explainGate(fields, SAMPLES.xThread, async () => { throw new Error("down"); });
  assert.equal(broken.explanation, null);
  assert.equal(broken.fields, fields);
});

test("review cases: ISO date-times, sentence-bounded time and zone, no 'UTC - 10 winners' offset", () => {
  assert.equal(p("Deadline: 2026-12-15T18:00:00Z").deadline.iso, "2026-12-15T18:00:00Z");
  assert.equal(p("Deadline: 2026-12-15T18:00+05:30 sharp").deadline.iso, "2026-12-15T18:00:00+05:30");
  assert.equal(p("Deadline: Dec 15 2026 18:00 UTC. Twitter Space at 3pm ET.").deadline.iso, "2026-12-15T18:00:00Z");
  const r = p("Submissions close Dec 15 2026. Winners announced Dec 20 at 5pm ET.");
  assert.equal(r.deadline.date, "2026-12-15");
  assert.equal(r.deadline.iso, null);
  assert.equal(p("Built by the Celo team on Dec 20 2026. Deadline: Dec 15 2026, 23:59 UTC").deadline.iso, "2026-12-15T23:59:00Z");
  assert.equal(p("Deadline: Dec 15 2026 23:59 UTC - 10 winners").deadline.iso, "2026-12-15T23:59:00Z");
});

test("review cases: the labelled pool beats a nearby amount; word multipliers", () => {
  assert.equal(p("Win $1,000! $10,000 prize pool").prize.usd, 10000);
  assert.equal(p("1st place $500, $5,000 total").prize.usd, 5000);
  assert.equal(p("Prize pool: $10,000. Minimum $50,000 TVL").prize.usd, 10000);
  assert.equal(p("A $10 million prize fund").prize.usd, 10_000_000);
});

test("review cases: eligible/excluded country lists; counts are not ages", () => {
  const a = p("Eligible countries: US, Canada.").eligibility.region;
  assert.deepEqual([a.rule, a.only], ["only", ["US", "Canada"]]);
  const b = p("Excluded countries: Iran, North Korea.").eligibility.region;
  assert.deepEqual([b.rule, b.excluded], ["excluded", ["Iran", "North Korea"]]);
  assert.equal(p("Post at least 20 tweets to qualify").eligibility.age, "unknown");
  assert.deepEqual(p("Must be 18+ to participate").eligibility.age, { min: 18 });
});
