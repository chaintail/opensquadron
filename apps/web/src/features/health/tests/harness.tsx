/**
 * Test page for S13: the real shell and Health screen over the offline data set, in one state.
 * Served by the Vite dev server at /src/features/health/tests/harness.html?state=<state>.
 *
 * Findings come from the squads package's own checks run over the snapshot and proposals of each
 * state, so a row's words are the words a live read would give.
 *
 * States: pass, all, warn, danger, lingering, stale-approved, empty, loading, error, watch (lingering,
 * watching a key), nonmember (lingering, the agent key connected).
 * `window.__s12.failNow()` makes every later read fail, which is the stale state.
 */
// The squads package reads Buffer and process while it loads; the data layer's shim goes first.
import "../../../data/live/runtime.ts";
import { healthFindings } from "@opensquadron/squads";
import { evidence, instructions } from "./nonce.ts";
import { LiveDataError } from "../../../data/live/errors.ts";
import { createFixtureData, FIXTURE_OBSERVED_AT } from "../../../data/fixture/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import { AGENT, CONTROLLER, DIRECTOR, mountHarness } from "../../members/tests/support.tsx";

const state = new URLSearchParams(location.search).get("state") ?? "pass";

/** Two humans, a 60 s time lock, rent to vault 0, no limits: the five P0 checks pass. */
export function healthData(name: string): FixtureData {
  const d = createFixtureData();
  const now = Date.now();
  const s = d.snapshot;
  const humans = s.members.filter((m) => m.kind === "human" && m.key !== DIRECTOR);
  const agent = s.members.find((m) => m.key === AGENT)!;
  Object.assign(s, { members: humans, threshold: 2, timeLockSec: 60, configAuthority: null, rentCollector: s.vaults[0]!.address, spendingLimits: [] });
  const shift = now - FIXTURE_OBSERVED_AT;
  d.proposals = d.proposals.map((p) => ({
    ...p,
    statusAt: p.statusAt + shift,
    executableAt: p.executableAt === undefined ? undefined : p.executableAt + shift,
  }));
  // The approved proposal waits out its lock, so nothing lingers unless a state says so.
  const approve = (index: string, ago: number, stale = false) => {
    const p = d.proposals.find((x) => x.index === index)!;
    Object.assign(p, { status: "approved", stale, statusAt: now - ago, executableAt: now - ago + 60_000, approved: [CONTROLLER, humans[0]!.key] });
  };
  const day = 86_400_000;
  if (name === "warn") s.timeLockSec = 0;
  if (name === "danger") {
    s.members = [...humans, { key: DIRECTOR, initiate: true, vote: true, execute: true, label: "Director", kind: "human" }];
    s.threshold = 1;
  }
  // The watched key and the key that cannot vote see the same two lingering proposals.
  if (["lingering", "watch", "nonmember", "partial-error", "cancelled"].includes(name)) {
    approve("5", 2 * day + 600_000);
    approve("6", day + 3_600_000);
    if (name === "cancelled") d.proposals.find((p) => p.index === "5")!.cancelled = [CONTROLLER];
  }
  if (name === "stale-approved") approve("4", 3 * day, true);
  if (name === "all") {
    s.members = [...humans, agent];
    s.spendingLimits = [];
  }
  instructions(s, d.proposals, name);
  d.health =
    name === "empty"
      ? []
      : healthFindings(s, { proposals: d.proposals, nonce: evidence(s, d.proposals, name) }, { now, endpoint: "https://api.mainnet-beta.solana.com", lingerMs: day })
          .filter((f) => name !== "partial" || !/H[67]/.test(f.check));
  const nonce = d.health.find(f => f.check.includes("H6"));
  if (nonce && name === "nonce-obsolete") {
    nonce.inputs = { proposalsScanned: "8", memberNonceAccounts: "0" };
    nonce.title = "Obsolete report";
  }
  if (nonce && name === "nonce-unbound") {
    nonce.verdict = "stop";
    nonce.inputs.signatureHits = "99:advanceNonceFirst:invalid";
    nonce.inputs.nonceAccounts = "provider.invalid:unverified";
    nonce.inputs.notRun = "https://sensitive.invalid";
  }
  if (name === "mismatch") s.threshold = 1;
  if (name === "old") for (const f of d.health) for (const r of f.sources) r.observedAt = now - day;
  return d;
}

mountHarness({
  data: healthData(state),
  screen: "health",
  hold: state === "loading",
  fail: state === "error",
  failure: state === "partial-error" ? { name: "useSquadron", error: new Error("Account read unavailable") }
    : state === "rate" ? { name: "useProposals", error: Object.assign(new LiveDataError("RATE_LIMITED", "Too many requests"), { retryAt: Date.now() + 90_000 }) }
    : undefined,
  who: state === "watch" ? "watch" : "wallet",
  key: state === "nonmember" ? AGENT : CONTROLLER,
});
