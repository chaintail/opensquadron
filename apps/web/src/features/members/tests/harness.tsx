/**
 * Test page for S12: the real shell and Members screen over the offline data set, in one state.
 * Served by the Vite dev server at /src/features/members/tests/harness.html?state=<state>.
 *
 * States include default (2 humans), agent, authority, limits, long, loading, error,
 * watch, none, index-zero, index-max and index-invalid.
 * `window.__s12.failNow()` makes every later read fail, which is the stale state.
 */
import { createFixtureData } from "../../../data/fixture/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import { AGENT, CONTROLLER, DIRECTOR, TREASURER, mountHarness } from "./support.tsx";

const state = new URLSearchParams(location.search).get("state") ?? "default";

/** Two humans, threshold 2, a 60 s time lock, rent to vault 0, no limits, no config authority. */
export function membersData(name: string): FixtureData {
  const d = createFixtureData();
  const s = d.snapshot;
  const humans = s.members.filter((m) => m.kind === "human" && m.key !== DIRECTOR);
  const agent = s.members.find((m) => m.key === AGENT)!;
  const limits = s.spendingLimits;
  Object.assign(s, { members: humans, threshold: 2, timeLockSec: 60, configAuthority: null, rentCollector: s.vaults[0]!.address, spendingLimits: [] });
  if (name === "agent" || name === "agent-wallet") s.members = [...humans, agent];
  if (name === "excess") s.members = [...humans, { ...agent, execute: true }];
  if (name === "authority") s.configAuthority = DIRECTOR;
  if (name === "single-vote") Object.assign(s, { threshold: 1, timeLockSec: 0 });
  if (name === "index-zero") {
    Object.assign(s, { transactionIndex: "0", staleTransactionIndex: "0" });
    d.proposals = [];
  }
  if (name === "index-max") Object.assign(s, { transactionIndex: "18446744073709551615", staleTransactionIndex: "55" });
  if (name === "index-invalid") Object.assign(s, { transactionIndex: "12", staleTransactionIndex: "13" });
  if (name === "limits") {
    s.members = [...humans, agent];
    s.spendingLimits = [
      ...limits,
      { ...limits[0]!, address: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", mint: "SOL", amount: "2500000000", remaining: "2500000000", period: "week", members: [AGENT], destinations: [] },
    ];
  }
  if (name === "long") {
    s.members = [
      { ...humans[0]!, label: "Chief financial officer and treasurer of the operating company" },
      { ...humans[1]!, label: undefined },
      { ...agent, label: "Treasury agent for the Reserve vault" },
    ];
    s.rentCollector = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1";
  }
  return d;
}

mountHarness({
  data: membersData(state),
  screen: "members",
  hold: state === "loading",
  fail: state === "error",
  who: state === "watch" ? "watch" : state === "none" ? "none" : "wallet",
  key: state === "agent-wallet" ? AGENT : state === "long" ? TREASURER : CONTROLLER,
});
