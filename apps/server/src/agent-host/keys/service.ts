/**
 * The agent key service (PLAN section 3.4 `agent-host`, decision 14): one Initiate-only key per squadron,
 * generated here or imported, sealed at rest under the server secret, paused or resumed by members.
 *
 * The only way a key signs is `signProposal`: a paused agent is refused first, then the proposal-only
 * guard reads the bytes, and only then is the key decrypted, used once and dropped. The pause flag is
 * read again from disk immediately before the signature, so a pause from any process takes effect.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Address, ConfigAction, PreparedTx, SignIntent, UnixMs, VerifyOptions } from "@opensquadron/contracts";
import { signProposalOnly } from "@opensquadron/agent/server";
import { TX_REFUSAL_MESSAGES, TxRefusedError } from "@opensquadron/txcheck";
import type { AgentSigner, GuardedSignature } from "@opensquadron/agent/server";
import { AgentKeyError } from "./errors.ts";
import { AgentKeypair } from "./keypair.ts";
import { ServerSecret } from "./secret.ts";
import { AGENT_KEY_FILE_FORMAT, AgentKeyStore, isAddress } from "./store.ts";
import type { AgentKeyOrigin, StoredAgentKey } from "./store.ts";

/** Environment variable naming the key directory; relative paths resolve from the working directory. */
export const AGENT_KEYS_DIR_ENV = "AGENT_KEYS_DIR";
export const DEFAULT_AGENT_KEYS_DIR = "state/agent-keys";

function isGitMarker(dotGit: string): boolean {
  if (!existsSync(dotGit)) return false;
  try {
    const stat = lstatSync(dotGit);
    if (stat.isDirectory()) return existsSync(resolve(dotGit, "HEAD"));
    if (stat.isFile()) return readFileSync(dotGit, "utf8").trimStart().startsWith("gitdir:");
    return false;
  } catch {
    return false;
  }
}

/** True when `dir` or any ancestor directory is a git repository checkout or worktree. */
export function isInsideGitRepo(dir: string): boolean {
  let current = resolve(dir);
  for (;;) {
    if (isGitMarker(resolve(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Resolves the agent key directory from `explicitDir` or `AGENT_KEYS_DIR`. When neither is configured,
 * refuses to use the default directory if it would land inside a git repository tree.
 */
export function resolveAgentKeysDir(
  env: NodeJS.ProcessEnv = process.env,
  options: { explicitDir?: string; cwd?: string } = {},
): string {
  const configured = options.explicitDir?.trim() || env[AGENT_KEYS_DIR_ENV]?.trim();
  if (configured) return configured;
  const resolvedDefault = resolve(options.cwd ?? process.cwd(), DEFAULT_AGENT_KEYS_DIR);
  if (isInsideGitRepo(resolvedDefault)) {
    throw new AgentKeyError("storeInRepo");
  }
  return resolvedDefault;
}

/** What the service tells callers about a key. It never carries key material. */
export interface AgentKeyInfo {
  multisig: Address;
  address: Address;
  paused: boolean;
  origin: AgentKeyOrigin;
  createdAt: UnixMs;
  updatedAt: UnixMs;
}

export interface AgentKeyIssued {
  key: AgentKeyInfo;
  /** The config action the members propose to add the key: Initiate only. */
  addMember: ConfigAction;
}

/** A Solana keypair file, by path or by its bytes. Bytes passed in are wiped after import. */
export type AgentKeySource = { path: string } | { bytes: Uint8Array };

export interface AgentKeyServiceOptions {
  dir: string;
  secret: ServerSecret;
  now?: () => UnixMs;
}

/** The AddMember action for an agent key: Initiate, never vote or execute. */
export function addMemberAction(address: Address): ConfigAction {
  return { op: "addMember", newMember: { key: address, initiate: true, vote: false, execute: false } };
}

function info(r: StoredAgentKey): AgentKeyInfo {
  return { multisig: r.multisig, address: r.address, paused: r.paused, origin: r.origin, createdAt: r.createdAt, updatedAt: r.updatedAt };
}

export class AgentKeyService {
  readonly #store: AgentKeyStore;
  readonly #secret: ServerSecret;
  readonly #now: () => UnixMs;

  constructor(options: AgentKeyServiceOptions) {
    this.#store = new AgentKeyStore(options.dir);
    this.#secret = options.secret;
    this.#now = options.now ?? Date.now;
  }

  /** From `AGENT_KEY_SECRET` and `AGENT_KEYS_DIR` (refuses default `state/agent-keys` inside a git checkout). */
  static fromEnv(env: NodeJS.ProcessEnv = process.env, options: { cwd?: string } = {}): AgentKeyService {
    const secret = ServerSecret.fromEnv(env);
    const dir = resolveAgentKeysDir(env, options);
    return new AgentKeyService({ dir, secret });
  }

  /** Generates and seals a new key for `multisig`; `exists` if it already has one. */
  create(multisig: Address): AgentKeyIssued {
    return this.#insert(multisig, AgentKeypair.generate(), "generated");
  }

  /**
   * Seals an existing Solana keypair for `multisig`. With `expectAddress`, refuses any other key.
   * The secret is never echoed: a bad file reads `keyInvalid`, a wrong key `keyMismatch`.
   */
  importKey(multisig: Address, source: AgentKeySource, options: { expectAddress?: Address } = {}): AgentKeyIssued {
    if (!isAddress(multisig)) throw new AgentKeyError("squadronInvalid");
    let bytes: Buffer | Uint8Array;
    if ("path" in source) {
      try {
        bytes = readFileSync(source.path);
      } catch {
        throw new AgentKeyError("keySourceUnreadable");
      }
    } else {
      bytes = source.bytes;
    }
    let pair: AgentKeypair;
    try {
      pair = AgentKeypair.fromKeypairBytes(bytes);
    } finally {
      bytes.fill(0);
    }
    if (options.expectAddress !== undefined && pair.address !== options.expectAddress) throw new AgentKeyError("keyMismatch");
    return this.#insert(multisig, pair, "imported");
  }

  get(multisig: Address): AgentKeyInfo | null {
    const r = this.#store.read(multisig);
    return r ? info(r) : null;
  }

  list(): AgentKeyInfo[] {
    return this.#store.list().flatMap((m) => {
      const r = this.#store.read(m);
      return r ? [info(r)] : [];
    });
  }

  pause(multisig: Address): AgentKeyInfo {
    return this.setPaused(multisig, true);
  }

  resume(multisig: Address): AgentKeyInfo {
    return this.setPaused(multisig, false);
  }

  setPaused(multisig: Address, paused: boolean): AgentKeyInfo {
    const r = this.#required(multisig);
    if (r.paused === paused) return info(r);
    const next: StoredAgentKey = { ...r, paused, updatedAt: this.#now() };
    this.#store.replace(next);
    return info(next);
  }

  /**
   * Signs a transaction that only creates the proposal `intent` names (or a buffer for it) in `multisig`,
   * as that squadron's agent. Refuses a paused agent, an intent for another squadron and anything the
   * proposal-only guard refuses, before the key is decrypted. Returns the signed bytes; sending them is
   * the caller's step.
   */
  async signProposal(
    multisig: Address,
    prepared: PreparedTx,
    intent: SignIntent,
    options: VerifyOptions = {},
  ): Promise<GuardedSignature> {
    const r = this.#required(multisig);
    if (r.paused) throw new AgentKeyError("paused");
    const signer: AgentSigner = {
      address: r.address,
      sign: async (message) => this.#signNow(multisig, r.address, message),
    };
    if (intent.multisig !== multisig) {
      throw new TxRefusedError({ code: "wrongMultisig", message: TX_REFUSAL_MESSAGES.wrongMultisig, detail: `intent for ${intent.multisig}, key of ${multisig}` });
    }
    return signProposalOnly(prepared, signer, intent, options);
  }

  #signNow(multisig: Address, address: Address, message: Uint8Array): Uint8Array {
    const r = this.#required(multisig);
    if (r.paused) throw new AgentKeyError("paused");
    if (r.address !== address) throw new AgentKeyError("keyMismatch");
    const seed = this.#secret.open(r.multisig, r.address, r.sealed);
    try {
      const pair = AgentKeypair.fromSeed(seed);
      if (pair.address !== r.address) throw new AgentKeyError("keyUnreadable");
      return pair.sign(message);
    } finally {
      seed.fill(0);
    }
  }

  #required(multisig: Address): StoredAgentKey {
    const r = this.#store.read(multisig);
    if (!r) throw new AgentKeyError("notFound");
    return r;
  }

  #insert(multisig: Address, pair: AgentKeypair, origin: AgentKeyOrigin): AgentKeyIssued {
    if (!isAddress(multisig)) throw new AgentKeyError("squadronInvalid");
    const now = this.#now();
    const seed = pair.seed();
    let record: StoredAgentKey;
    try {
      record = {
        format: AGENT_KEY_FILE_FORMAT,
        version: 1,
        multisig,
        address: pair.address,
        paused: false,
        origin,
        createdAt: now,
        updatedAt: now,
        sealed: this.#secret.seal(multisig, pair.address, seed),
      };
    } finally {
      seed.fill(0);
    }
    this.#store.insert(record);
    return { key: info(record), addMember: addMemberAction(record.address) };
  }

  toJSON(): string {
    return "[agent key service]";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "AgentKeyService";
  }
}
