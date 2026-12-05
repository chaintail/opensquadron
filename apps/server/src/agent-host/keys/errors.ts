/**
 * Agent key errors. Every message is a fixed sentence: no key byte, secret, file content or path ever
 * reaches an error, a log or an HTTP response through this type.
 */
export type AgentKeyErrorCode =
  | "secretMissing"
  | "secretInvalid"
  | "keyInvalid"
  | "keySourceUnreadable"
  | "keyMismatch"
  | "keyUnreadable"
  | "squadronInvalid"
  | "notFound"
  | "exists"
  | "paused"
  | "storeUnsafe"
  | "storeInRepo"
  | "recordInvalid";

export const AGENT_KEY_ERROR_MESSAGES: Record<AgentKeyErrorCode, string> = {
  secretMissing: "The agent key secret is not configured.",
  secretInvalid: "The agent key secret must be at least 32 random bytes, in base64 or hex.",
  keyInvalid: "The key is not an Ed25519 keypair in the Solana keypair format.",
  keySourceUnreadable: "The key file cannot be read.",
  keyMismatch: "The key does not match the expected agent address.",
  keyUnreadable: "The agent key cannot be decrypted with this server secret.",
  squadronInvalid: "The squadron address is not a valid address.",
  notFound: "This squadron has no agent key.",
  exists: "This squadron already has an agent key.",
  paused: "The agent is paused and signs nothing.",
  storeUnsafe: "The agent key store must be a private directory of private regular files.",
  storeInRepo: "The default agent key directory cannot lie inside a git repository; set AGENT_KEYS_DIR.",
  recordInvalid: "The agent key record is not in the expected format.",
};

/** HTTP status a route should answer for each code; the body carries the fixed message only. */
export const AGENT_KEY_ERROR_STATUS: Record<AgentKeyErrorCode, number> = {
  secretMissing: 503,
  secretInvalid: 503,
  keyInvalid: 400,
  keySourceUnreadable: 400,
  keyMismatch: 400,
  keyUnreadable: 500,
  squadronInvalid: 400,
  notFound: 404,
  exists: 409,
  paused: 409,
  storeUnsafe: 500,
  storeInRepo: 500,
  recordInvalid: 500,
};

export class AgentKeyError extends Error {
  readonly code: AgentKeyErrorCode;
  readonly status: number;
  constructor(code: AgentKeyErrorCode) {
    super(AGENT_KEY_ERROR_MESSAGES[code]);
    this.name = "AgentKeyError";
    this.code = code;
    this.status = AGENT_KEY_ERROR_STATUS[code];
  }
}

export function isAgentKeyError(e: unknown): e is AgentKeyError {
  return e instanceof AgentKeyError;
}
