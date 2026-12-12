import { rehearsal } from "../deployment/fixtures.ts";
import { check, Fault, sha } from "../uptime/http.ts";
import { policy, review, type Policy } from "./review.ts";

// No external inputs, service calls or clock waits. All times and host facts below are simulated.
export async function scenario(action: Policy["action"], now: number) {
  const { change, before, after } = await rehearsal(now);
  const volumeSha256 = sha("scratch state volume");
  const limits = policy({ schema: "drill/1", action, change, volumeSha256, recoveryLimitMs: 60_000, stabilityMs: 30_000 });
  const startedAt = now - 100_000;
  const template = action === "restart" ? after : before;
  const inventory = (delta: number, recovered: boolean) => {
    const instant = startedAt + delta;
    const bootSha256 = sha(action === "restart" && recovered ? "synthetic reboot" : "synthetic boot");
    const started = recovered ? startedAt + 15_000 : startedAt - 100_000;
    return { ...structuredClone(template), observedAt: instant, since: instant - 500,
      backup: { ...template.backup, completedAt: startedAt - 120_000 },
      verified: { ...template.verified, completedAt: startedAt - 60_000 },
      uptime: { ...structuredClone(template.uptime), observedAt: instant - 100 },
      host: { bootSha256, volumeSha256, webRestart: "unless-stopped", serverRestart: "unless-stopped",
        loopbackOnly: true, databaseMode: "0600", stateMode: "0700", ownerMatches: true, stateWritable: true,
        webStartedAt: started, serverStartedAt: started } };
  };
  const failure = { ...inventory(5000, false), active: { web: null as string | null, server: change.candidate.server },
    uptime: { ok: false } };
  return { limits, evidence: { schema: "observations/1", before: inventory(-1000, false),
    startedAt, failure, first: inventory(20_000, true), stable: inventory(90_000, true) } };
}

export async function rehearse(now = Date.now()) {
  const results = [];
  for (const action of ["restart", "rollback"] as const) {
    const { limits, evidence } = await scenario(action, now);
    const baseline = review(limits, evidence, "preflight", evidence.startedAt);
    let triggered = false;
    try { review(limits, { ...evidence, stable: null }, "verify", now); }
    catch (error) { triggered = error instanceof Fault && error.message === "missing-recovery"; }
    check(triggered, "alert-not-exercised");
    const restored = review(limits, evidence, "verify", now);
    results.push({ action, events: [baseline.event, "attention", restored.event] });
  }
  return { ok: true, simulated: true, results };
}

if (import.meta.main) {
  try { console.log(JSON.stringify(await rehearse())); }
  catch {
    console.log(JSON.stringify({ ok: false, simulated: true, event: "attention" }));
    process.exitCode = 1;
  }
}
