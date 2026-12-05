/**
 * Seals an existing agent keypair for one squadron, for the rig agent keys of `proof/rig-keys.json`.
 *
 *   AGENT_KEY_SECRET=... node apps/server/src/agent-host/keys/import-key.ts \
 *     --multisig <squadron address> --key-file <keypair.json> [--role demo-agent | --expect <address>] [--dir <key dir>]
 *
 * The key must match the public address recorded for `--role` (default `demo-agent`) or `--expect`.
 * Prints the squadron, the agent address and the AddMember action; never the key.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Address } from "@opensquadron/contracts";
import { isAgentKeyError } from "./errors.ts";
import { AgentKeyService, resolveAgentKeysDir } from "./service.ts";
import { ServerSecret } from "./secret.ts";

const RIG_KEYS = new URL("../../../../../proof/rig-keys.json", import.meta.url);

/** The public address `proof/rig-keys.json` records for `role`. */
export function rigKeyAddress(role: string, file: URL | string = RIG_KEYS): Address {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { keys?: { role?: unknown; address?: unknown }[] };
  const found = parsed.keys?.find((k) => k.role === role);
  if (!found || typeof found.address !== "string") throw new Error(`proof/rig-keys.json has no address for role ${role}`);
  return found.address;
}

export function runImport(argv: string[], env: NodeJS.ProcessEnv, write: (line: string) => void): number {
  let values: { multisig?: string; "key-file"?: string; role?: string; expect?: string; dir?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { multisig: { type: "string" }, "key-file": { type: "string" }, role: { type: "string" }, expect: { type: "string" }, dir: { type: "string" } },
      strict: true,
    }));
  } catch {
    write("usage: import-key --multisig <address> --key-file <path> [--role <role> | --expect <address>] [--dir <path>]");
    return 2;
  }
  if (!values.multisig || !values["key-file"] || (values.role && values.expect)) {
    write("usage: import-key --multisig <address> --key-file <path> [--role <role> | --expect <address>] [--dir <path>]");
    return 2;
  }
  let expectAddress: Address;
  try {
    expectAddress = values.expect ?? rigKeyAddress(values.role ?? "demo-agent");
  } catch (e) {
    write(`import failed: ${e instanceof Error ? e.message : "proof/rig-keys.json is unreadable"}`);
    return 1;
  }
  try {
    const secret = ServerSecret.fromEnv(env);
    const dir = resolveAgentKeysDir(env, values.dir !== undefined ? { explicitDir: values.dir } : {});
    const service = new AgentKeyService({ dir, secret });
    const issued = service.importKey(values.multisig, { path: values["key-file"] }, { expectAddress });
    write(JSON.stringify({ multisig: issued.key.multisig, address: issued.key.address, paused: issued.key.paused, addMember: issued.addMember }));
    return 0;
  } catch (e) {
    // Only the fixed sentences of AgentKeyError are printed; anything else is named, not echoed.
    write(`import failed: ${isAgentKeyError(e) ? `${e.code}: ${e.message}` : e instanceof Error ? e.name : "unexpected error"}`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = runImport(process.argv.slice(2), process.env, (line) => console.log(line));
}
