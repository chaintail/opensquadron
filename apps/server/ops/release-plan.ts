import { assess, pinned, plan } from "../../../ops/deployment/release.ts";
import { check, Fault, readConfig, record } from "../../../ops/uptime/http.ts";

// Both deploy entrypoints consume the existing release gate. Read each file
// once, then pass only verified identifiers to Bash, never a shell fragment.
try {
  const [service, path, digest, inventory, stage, ...extra] = process.argv.slice(2);
  check((service === "web" || service === "server") && path && digest && inventory
    && (stage === "preflight" || stage === "rollback") && !extra.length, "arguments");
  const change = plan(pinned(path, digest));
  const facts = readConfig(inventory);
  const selection = assess(change, facts, stage);
  check(record(facts) && record(facts.active), "inventory");
  // A stopped service is valid only during an independently requested rollback.
  const current = facts.active[service] ?? "-";
  console.log(selection.commit, selection[service], current, change.previous[service], change.candidate[service]);
} catch (error) {
  console.error("FAIL release assessment", error instanceof Fault ? error.message : "invalid-input");
  process.exitCode = 1;
}
