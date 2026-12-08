/**
 * Configuration, rehearsal squadron defaults, hard spend-cap ceilings, CLI argument parsing,
 * allow-listed environment forwarding metadata, and secret redaction for the Cut 1 web
 * integration driver.
 *
 * Money values stay exact decimal strings (`Exact`) or integer raw amounts (`U64` / `bigint`).
 * No secret value is ever logged or written to disk.
 */
import { PublicKey } from "@solana/web3.js";
import type { Address, Exact, U64 } from "@opensquadron/contracts";
import { compare, normalize } from "@opensquadron/risk";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";

/** `list-check` is read-only: no key file, no wallet signature, no transaction sent. */
export type DriverMode = "read" | "dry" | "live" | "create-dry" | "create-live" | "list-check";

export const USDC_MINT: Address = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const DEFAULT_BASE_URL = "https://app.opensquadron.com";
export const DEFAULT_RPC_SECONDARY = "https://solana-rpc.publicnode.com";
export const DEFAULT_RPC_PRIMARY = `${DEFAULT_BASE_URL}/v1/rpc`;

/** Rehearsal squadron record committed in `proof/rig.json` and `proof/rig-keys.json`. */
export const REHEARSAL_SQUADRON = Object.freeze({
  multisig: "87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt" as Address,
  vault: "H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE" as Address,
  vaultIndex: 0,
  vaultUsdcAta: associatedTokenAddress(
    "H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE",
    USDC_MINT,
    TOKEN_PROGRAM,
  ),
  voter1: "Bde9T1VuhUYqrXzqrtJem9fmmvAdDTehqpbGfTsqjSn1" as Address,
  voter2: "EX9jrzshwwsiYfK3pEt8Zs6yhvH2qRoUwS5uEhfVz4xH" as Address,
  agent: "GiybMdc1ctf1tzJKR54HBb5MWcpwsPCmYcCfgFwDP7Wa" as Address,
  threshold: 2,
  timeLockSec: 60,
});

/** Exact allow-list of environment variables forwarded from do-box to run-box over stdin. */
export const FORWARDED_ENV_ALLOWLIST = Object.freeze([
  "CF_ACCESS_CLIENT_ID",
  "CF_ACCESS_CLIENT_SECRET",
  "OSQ_BASE_URL",
  "OSQ_MULTISIG",
  "OSQ_RPC_PRIMARY",
  "OSQ_RPC_SECONDARY",
  "OSQ_MEMBER1_PUBKEY",
  "OSQ_MEMBER2_PUBKEY",
  "OSQ_MEMBER1_KEY_FILE",
  "OSQ_MEMBER2_KEY_FILE",
  "OSQ_RENT_PAYER_KEY_FILE",
  "OSQ_INT_TIMEOUT",
  "OSQ_WEB_CPUS",
  "OSQ_LOCK_WAIT",
  "OSQ_MIN_FREE_GIB",
] as const);

export interface SpendCaps {
  /** Maximum perp short notional in USD per run (exact decimal string). */
  readonly maxPositionUsd: Exact;
  /** Maximum total lamports moved/spent across vault + members + rent payer per run. */
  readonly maxLamports: U64;
  /** Maximum raw USDC (6 decimals) escrowed/moved per run. */
  readonly maxUsdcRaw: U64;
  /** Maximum net USDC loss (6 decimals) tolerated after close per run. */
  readonly maxNetUsdcLossRaw: U64;
  /** Maximum priority fee per single signed transaction in lamports. */
  readonly maxPriorityFeeLamports: U64;
}

/**
 * Hard upper ceilings enforced even when the operator passes explicit CLI cap flags.
 * Prevents a typo in an operator command from opening an oversized position.
 */
export const HARD_CAP_CEILINGS: Readonly<SpendCaps> = Object.freeze({
  maxPositionUsd: "100.00",
  maxLamports: "50000000", // 0.05 SOL per run
  maxUsdcRaw: "20000000", // 20.00 USDC collateral moved per run
  maxNetUsdcLossRaw: "2000000", // 2.00 USDC net loss per run
  maxPriorityFeeLamports: "50000", // 0.00005 SOL per tx
});

/** Default spend caps used in read/dry checks and recommended for the live rehearsal pass. */
export const DEFAULT_CAPS: Readonly<SpendCaps> = Object.freeze({
  maxPositionUsd: "25.00",
  maxLamports: "30000000", // 0.03 SOL per run
  maxUsdcRaw: "15000000", // 15.00 USDC collateral moved per run
  maxNetUsdcLossRaw: "1000000", // 1.00 USDC net loss per run
  maxPriorityFeeLamports: "20000", // 0.00002 SOL per tx
});

/** Minimum pre-flight balances required before a live pass starts. */
export const MIN_PREFLIGHT_BALANCES = Object.freeze({
  vaultLamports: "100000000", // 0.10 SOL (so hedge planner has SOL exposure + position rent)
  vaultUsdcRaw: "11000000", // 11.00 USDC (Jupiter minimum collateral + fees)
  member1Lamports: "15000000", // 0.015 SOL (proposal rent + tx fees across 2 runs)
  member2Lamports: "5000000", // 0.005 SOL (approval tx fees across 2 runs)
  rentPayerLamports: "5000000", // 0.005 SOL when a distinct rent payer is configured
});

export interface AccessHeaders {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface LiveKeyFiles {
  readonly member1KeyFile: string;
  readonly member2KeyFile: string;
  readonly rentPayerKeyFile: string;
}

export interface DriverConfig {
  readonly mode: DriverMode;
  readonly baseUrl: string;
  readonly baseOrigin: string;
  readonly multisig: Address;
  readonly rpcPrimary: string;
  readonly rpcSecondary: string;
  readonly runs: number;
  readonly ratioPct: number;
  readonly journalPath: string | null;
  readonly outDir: string;
  readonly understandRealFunds: boolean;
  readonly caps: SpendCaps;
  readonly accessHeaders: AccessHeaders | null;
  readonly member1Pubkey: Address;
  readonly member2Pubkey: Address;
  readonly keyFiles: LiveKeyFiles | null;
  readonly keeperTimeoutMs: number;
  readonly stepTimeoutMs: number;
  readonly createMember: Address | null;
  readonly createCreator: Address | null;
  readonly createName: string;
  /** `list-check`: the member whose wallet identity opens S03 (discovery by member key). */
  readonly listMember: Address | null;
  /** `list-check`: the landing signature recorded with a newly created squadron, if known. */
  readonly listSignature: string | null;
}

export class ConfigError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
  }
}

export function validateAddress(raw: string, label: string): Address {
  const trimmed = raw.trim();
  if (!trimmed) throw new ConfigError("INVALID_ADDRESS", `Missing ${label} address`);
  try {
    return new PublicKey(trimmed).toBase58();
  } catch {
    throw new ConfigError("INVALID_ADDRESS", `Invalid ${label} address: ${trimmed}`);
  }
}

export function validateHttpsOrLocalUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new ConfigError("INVALID_URL", `Missing ${label} URL`);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ConfigError("INVALID_URL", `Invalid ${label} URL: ${trimmed}`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new ConfigError("INVALID_URL", `${label} must be https:// (or http:// on loopback)`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new ConfigError("INVALID_URL", `${label} must not embed credentials`);
  }
  url.hash = "";
  const s = url.toString();
  return url.pathname === "/" && url.search === "" ? s.slice(0, -1) : s;
}

export function parseExactPositive(raw: string, label: string): Exact {
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(trimmed)) {
    throw new ConfigError("INVALID_CAP", `${label} must be a non-negative decimal string (got "${raw}")`);
  }
  const norm = normalize(trimmed);
  if (compare(norm, "0") <= 0) {
    throw new ConfigError("INVALID_CAP", `${label} must be strictly greater than zero`);
  }
  return norm;
}

export function parseU64Positive(raw: string, label: string): U64 {
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new ConfigError("INVALID_CAP", `${label} must be a non-negative integer string (got "${raw}")`);
  }
  const n = BigInt(trimmed);
  if (n <= 0n || n > 0xffff_ffff_ffff_ffffn) {
    throw new ConfigError("INVALID_CAP", `${label} must be between 1 and u64::MAX`);
  }
  return n.toString();
}

export function parseAccessHeaders(env: Readonly<Record<string, string | undefined>>): AccessHeaders | null {
  const clientId = env.CF_ACCESS_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.CF_ACCESS_CLIENT_SECRET?.trim() ?? "";
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret) {
    throw new ConfigError(
      "ACCESS_HEADERS_INCOMPLETE",
      "Both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be set together",
    );
  }
  if (/[\r\n]/.test(clientId) || /[\r\n]/.test(clientSecret)) {
    throw new ConfigError("ACCESS_HEADERS_INVALID", "Access header values must not contain line breaks");
  }
  return { clientId, clientSecret };
}

/** Parses JSON-RPC method names from a single request object or batch array. */
export function extractRpcMethods(postData: string | null): string[] {
  if (!postData) return [];
  try {
    const parsed = JSON.parse(postData) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    return items.flatMap((item) => {
      const m = (item as { method?: unknown } | null)?.method;
      return typeof m === "string" && m.length > 0 ? [m] : [];
    });
  } catch {
    return [];
  }
}

/** True ONLY when `targetUrl` shares the exact scheme+host+port origin as `baseOrigin`. */
export function shouldAttachAccessHeaders(targetUrl: string, baseOrigin: string): boolean {
  try {
    return new URL(targetUrl).origin === baseOrigin;
  } catch {
    return false;
  }
}

/** Collects secret strings that must never appear in logs, reports, or errors. */
export function secretStringsFrom(config: Pick<DriverConfig, "accessHeaders">): string[] {
  if (!config.accessHeaders) return [];
  return [config.accessHeaders.clientId, config.accessHeaders.clientSecret].filter((v) => v.length >= 4);
}

/** Strips any secret values and sensitive URL query tokens from arbitrary strings. */
export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s.length >= 4 && out.includes(s)) out = out.split(s).join("[REDACTED]");
  }
  out = out.replace(/([?&](?:api[-_]?key|access_token|token|secret)=)[^&\s"'<>]+/gi, "$1[REDACTED]");
  return out;
}

/** Deeply redacts secret strings before persisting JSON reports or journals. */
export function redactDeep<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") return redactText(value, secrets) as T;
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^cf-access-client-(id|secret)$/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactDeep(v, secrets);
      }
    }
    return out as T;
  }
  return value;
}

/**
 * Serializes a redacted report or journal object to formatted JSON, converting `bigint` fields
 * (such as Squads u64 args inside `CheckedTx`) to decimal strings and `Uint8Array` buffers to
 * base64 strings so `JSON.stringify` never throws.
 */
export function stringifyJsonReport(value: unknown): string {
  return `${JSON.stringify(
    value,
    (_key, v: unknown) => {
      if (typeof v === "bigint") return v.toString();
      if (v instanceof Uint8Array) return Buffer.from(v).toString("base64");
      return v;
    },
    2,
  )}\n`;
}

export function parseArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): DriverConfig {
  let modeRaw: string | null = null;
  let baseUrlRaw = env.OSQ_BASE_URL ?? DEFAULT_BASE_URL;
  let multisigRaw = env.OSQ_MULTISIG ?? REHEARSAL_SQUADRON.multisig;
  let rpcPrimaryRaw = env.OSQ_RPC_PRIMARY ?? "";
  let rpcSecondaryRaw = env.OSQ_RPC_SECONDARY ?? DEFAULT_RPC_SECONDARY;
  let runsRaw: string | null = null;
  let ratioRaw = "50";
  let journalPath: string | null = null;
  let outDir = ".cut1-out";
  let understandRealFunds = false;
  let maxPositionUsdRaw: string | null = null;
  let maxLamportsRaw: string | null = null;
  let maxUsdcRaw: string | null = null;
  let maxNetUsdcLossRaw: string | null = null;
  let maxPriorityFeeRaw: string | null = null;
  let keeperTimeoutRaw = "180000";
  let stepTimeoutRaw = "45000";
  let createMemberRaw: string | null = null;
  let createCreatorRaw: string | null = null;
  let createName = "";
  let listMemberRaw: string | null = null;
  let listSignatureRaw: string | null = null;

  const takeValue = (flag: string, idx: number): [string, number] => {
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new ConfigError("MISSING_ARG", `Flag ${flag} requires a value`);
    }
    return [next, idx + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--mode") {
      [modeRaw, i] = takeValue(arg, i);
    } else if (arg === "--base-url") {
      [baseUrlRaw, i] = takeValue(arg, i);
    } else if (arg === "--multisig") {
      [multisigRaw, i] = takeValue(arg, i);
    } else if (arg === "--rpc-primary") {
      [rpcPrimaryRaw, i] = takeValue(arg, i);
    } else if (arg === "--rpc-secondary") {
      [rpcSecondaryRaw, i] = takeValue(arg, i);
    } else if (arg === "--runs") {
      [runsRaw, i] = takeValue(arg, i);
    } else if (arg === "--ratio") {
      [ratioRaw, i] = takeValue(arg, i);
    } else if (arg === "--journal") {
      [journalPath, i] = takeValue(arg, i);
    } else if (arg === "--out-dir") {
      [outDir, i] = takeValue(arg, i);
    } else if (arg === "--i-understand-real-funds") {
      understandRealFunds = true;
    } else if (arg === "--max-position-usd") {
      [maxPositionUsdRaw, i] = takeValue(arg, i);
    } else if (arg === "--max-lamports") {
      [maxLamportsRaw, i] = takeValue(arg, i);
    } else if (arg === "--max-usdc") {
      [maxUsdcRaw, i] = takeValue(arg, i);
    } else if (arg === "--max-net-usdc-loss") {
      [maxNetUsdcLossRaw, i] = takeValue(arg, i);
    } else if (arg === "--max-priority-fee") {
      [maxPriorityFeeRaw, i] = takeValue(arg, i);
    } else if (arg === "--keeper-timeout-ms") {
      [keeperTimeoutRaw, i] = takeValue(arg, i);
    } else if (arg === "--step-timeout-ms") {
      [stepTimeoutRaw, i] = takeValue(arg, i);
    } else if (arg === "--create-member") {
      [createMemberRaw, i] = takeValue(arg, i);
    } else if (arg === "--create-creator") {
      [createCreatorRaw, i] = takeValue(arg, i);
    } else if (arg === "--create-name") {
      [createName, i] = takeValue(arg, i);
    } else if (arg === "--member") {
      [listMemberRaw, i] = takeValue(arg, i);
    } else if (arg === "--signature") {
      [listSignatureRaw, i] = takeValue(arg, i);
    } else {
      throw new ConfigError("UNKNOWN_ARG", `Unknown argument: ${arg}`);
    }
  }

  if (
    modeRaw !== "read" &&
    modeRaw !== "dry" &&
    modeRaw !== "live" &&
    modeRaw !== "create-dry" &&
    modeRaw !== "create-live" &&
    modeRaw !== "list-check"
  ) {
    throw new ConfigError(
      "INVALID_MODE",
      `Required --mode must be read, dry, live, create-dry, create-live, or list-check (got ${String(modeRaw)})`,
    );
  }
  const mode: DriverMode = modeRaw;
  const isCreateMode = mode === "create-dry" || mode === "create-live";
  const baseUrl = validateHttpsOrLocalUrl(baseUrlRaw, "base-url");
  const baseOrigin = new URL(baseUrl).origin;
  const multisig = validateAddress(multisigRaw, "multisig");
  const rpcPrimary = validateHttpsOrLocalUrl(rpcPrimaryRaw || `${baseOrigin}/v1/rpc`, "rpc-primary");
  const rpcSecondary = validateHttpsOrLocalUrl(rpcSecondaryRaw, "rpc-secondary");

  if (new URL(rpcPrimary).hostname === new URL(rpcSecondary).hostname) {
    throw new ConfigError(
      "SAME_RPC_HOST",
      "Primary and secondary RPC endpoints must use two independent hosts",
    );
  }

  const runs = runsRaw === null ? (mode === "live" ? 2 : 1) : Number(runsRaw);
  if (!Number.isInteger(runs) || runs < 1 || runs > 5 || (isCreateMode && runs !== 1)) {
    throw new ConfigError(
      "INVALID_RUNS",
      isCreateMode
        ? `--runs must be 1 for --mode ${mode} (one create per journal; got ${String(runsRaw)})`
        : `--runs must be an integer between 1 and 5 (got ${String(runsRaw)})`,
    );
  }

  const ratioPct = Number(ratioRaw);
  if (!Number.isInteger(ratioPct) || ratioPct < 5 || ratioPct > 100 || ratioPct % 5 !== 0) {
    throw new ConfigError("INVALID_RATIO", `--ratio must be a multiple of 5 between 5 and 100 (got ${ratioRaw})`);
  }

  const keeperTimeoutMs = Number(keeperTimeoutRaw);
  if (!Number.isInteger(keeperTimeoutMs) || keeperTimeoutMs < 5_000 || keeperTimeoutMs > 600_000) {
    throw new ConfigError("INVALID_TIMEOUT", `Invalid --keeper-timeout-ms: ${keeperTimeoutRaw}`);
  }
  const stepTimeoutMs = Number(stepTimeoutRaw);
  if (!Number.isInteger(stepTimeoutMs) || stepTimeoutMs < 5_000 || stepTimeoutMs > 300_000) {
    throw new ConfigError("INVALID_TIMEOUT", `Invalid --step-timeout-ms: ${stepTimeoutRaw}`);
  }

  if (mode === "live") {
    if (!understandRealFunds) {
      throw new ConfigError(
        "LIVE_CONFIRM_REQUIRED",
        "Refusing --mode live without --i-understand-real-funds",
      );
    }
    if (!maxPositionUsdRaw || !maxLamportsRaw || !maxUsdcRaw) {
      throw new ConfigError(
        "LIVE_CAPS_REQUIRED",
        "Refusing --mode live without explicit spend caps: --max-position-usd, --max-lamports, and --max-usdc are all required",
      );
    }
    if (!journalPath || journalPath.trim() === "") {
      throw new ConfigError(
        "LIVE_JOURNAL_REQUIRED",
        "Refusing --mode live without --journal <path>",
      );
    }
  }

  if (mode === "create-live") {
    if (!understandRealFunds) {
      throw new ConfigError(
        "LIVE_CONFIRM_REQUIRED",
        "Refusing --mode create-live without --i-understand-real-funds",
      );
    }
    if (!maxLamportsRaw) {
      throw new ConfigError(
        "LIVE_CAPS_REQUIRED",
        "Refusing --mode create-live without explicit --max-lamports cap",
      );
    }
    if (!journalPath || journalPath.trim() === "") {
      throw new ConfigError(
        "LIVE_JOURNAL_REQUIRED",
        "Refusing --mode create-live without --journal <path>",
      );
    }
    if (!createMemberRaw) {
      throw new ConfigError(
        "CREATE_MEMBER_REQUIRED",
        "Refusing --mode create-live without --create-member <address>",
      );
    }
  }

  const maxLamportsDefault = isCreateMode ? "10000000" : DEFAULT_CAPS.maxLamports;
  const maxLamportsCeiling = isCreateMode ? "20000000" : HARD_CAP_CEILINGS.maxLamports;

  const caps: SpendCaps = {
    maxPositionUsd: maxPositionUsdRaw
      ? parseExactPositive(maxPositionUsdRaw, "--max-position-usd")
      : DEFAULT_CAPS.maxPositionUsd,
    maxLamports: maxLamportsRaw
      ? parseU64Positive(maxLamportsRaw, "--max-lamports")
      : maxLamportsDefault,
    maxUsdcRaw: maxUsdcRaw
      ? parseU64Positive(maxUsdcRaw, "--max-usdc")
      : DEFAULT_CAPS.maxUsdcRaw,
    maxNetUsdcLossRaw: maxNetUsdcLossRaw
      ? parseU64Positive(maxNetUsdcLossRaw, "--max-net-usdc-loss")
      : DEFAULT_CAPS.maxNetUsdcLossRaw,
    maxPriorityFeeLamports: maxPriorityFeeRaw
      ? parseU64Positive(maxPriorityFeeRaw, "--max-priority-fee")
      : DEFAULT_CAPS.maxPriorityFeeLamports,
  };

  if (compare(caps.maxPositionUsd, HARD_CAP_CEILINGS.maxPositionUsd) > 0) {
    throw new ConfigError(
      "CAP_EXCEEDS_CEILING",
      `--max-position-usd ${caps.maxPositionUsd} exceeds hard ceiling ${HARD_CAP_CEILINGS.maxPositionUsd}`,
    );
  }
  if (BigInt(caps.maxLamports) > BigInt(maxLamportsCeiling)) {
    throw new ConfigError(
      "CAP_EXCEEDS_CEILING",
      `--max-lamports ${caps.maxLamports} exceeds hard ceiling ${maxLamportsCeiling}`,
    );
  }
  if (BigInt(caps.maxUsdcRaw) > BigInt(HARD_CAP_CEILINGS.maxUsdcRaw)) {
    throw new ConfigError(
      "CAP_EXCEEDS_CEILING",
      `--max-usdc ${caps.maxUsdcRaw} exceeds hard ceiling ${HARD_CAP_CEILINGS.maxUsdcRaw}`,
    );
  }
  if (BigInt(caps.maxNetUsdcLossRaw) > BigInt(HARD_CAP_CEILINGS.maxNetUsdcLossRaw)) {
    throw new ConfigError(
      "CAP_EXCEEDS_CEILING",
      `--max-net-usdc-loss ${caps.maxNetUsdcLossRaw} exceeds hard ceiling ${HARD_CAP_CEILINGS.maxNetUsdcLossRaw}`,
    );
  }
  if (BigInt(caps.maxPriorityFeeLamports) > BigInt(HARD_CAP_CEILINGS.maxPriorityFeeLamports)) {
    throw new ConfigError(
      "CAP_EXCEEDS_CEILING",
      `--max-priority-fee ${caps.maxPriorityFeeLamports} exceeds hard ceiling ${HARD_CAP_CEILINGS.maxPriorityFeeLamports}`,
    );
  }

  const accessHeaders = parseAccessHeaders(env);
  const member1Pubkey = validateAddress(env.OSQ_MEMBER1_PUBKEY ?? REHEARSAL_SQUADRON.voter1, "member1");
  const member2Pubkey = validateAddress(env.OSQ_MEMBER2_PUBKEY ?? REHEARSAL_SQUADRON.voter2, "member2");
  if (member1Pubkey === member2Pubkey) {
    throw new ConfigError("DUPLICATE_MEMBERS", "Member 1 and Member 2 public keys must be distinct");
  }

  if (mode !== "list-check" && (listMemberRaw !== null || listSignatureRaw !== null)) {
    throw new ConfigError("UNKNOWN_ARG", "--member and --signature apply to --mode list-check only");
  }
  if (mode === "list-check" && understandRealFunds) {
    throw new ConfigError("LIST_CHECK_READ_ONLY", "--mode list-check is read-only and takes no --i-understand-real-funds");
  }
  const listMember = listMemberRaw ? validateAddress(listMemberRaw, "member") : null;
  const listSignature = listSignatureRaw === null ? null : listSignatureRaw.trim();
  if (listSignature !== null && !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(listSignature)) {
    throw new ConfigError("INVALID_SIGNATURE", "--signature must be a base58 transaction signature");
  }

  const createMember = createMemberRaw ? validateAddress(createMemberRaw, "create-member") : null;
  const createCreator = createCreatorRaw ? validateAddress(createCreatorRaw, "create-creator") : null;
  if (createCreator && createMember && createCreator === createMember) {
    throw new ConfigError("DUPLICATE_MEMBERS", "--create-creator and --create-member must be distinct");
  }

  let keyFiles: LiveKeyFiles | null = null;
  if (mode === "live") {
    const member1KeyFile = env.OSQ_MEMBER1_KEY_FILE?.trim() ?? "";
    const member2KeyFile = env.OSQ_MEMBER2_KEY_FILE?.trim() ?? "";
    const rentPayerKeyFile = env.OSQ_RENT_PAYER_KEY_FILE?.trim() ?? "";
    if (!member1KeyFile || !member2KeyFile || !rentPayerKeyFile) {
      throw new ConfigError(
        "LIVE_KEY_FILES_REQUIRED",
        "Refusing --mode live without OSQ_MEMBER1_KEY_FILE, OSQ_MEMBER2_KEY_FILE, and OSQ_RENT_PAYER_KEY_FILE",
      );
    }
    keyFiles = { member1KeyFile, member2KeyFile, rentPayerKeyFile };
  } else if (mode === "create-live") {
    const member1KeyFile = env.OSQ_MEMBER1_KEY_FILE?.trim() ?? "";
    if (!member1KeyFile) {
      throw new ConfigError(
        "LIVE_KEY_FILES_REQUIRED",
        "Refusing --mode create-live without OSQ_MEMBER1_KEY_FILE",
      );
    }
    keyFiles = { member1KeyFile, member2KeyFile: "", rentPayerKeyFile: member1KeyFile };
  }

  return {
    mode,
    baseUrl,
    baseOrigin,
    multisig,
    rpcPrimary,
    rpcSecondary,
    runs,
    ratioPct,
    journalPath: journalPath ? journalPath.trim() : null,
    outDir: outDir.trim() || ".cut1-out",
    understandRealFunds,
    caps,
    accessHeaders,
    member1Pubkey,
    member2Pubkey,
    keyFiles,
    keeperTimeoutMs,
    stepTimeoutMs,
    createMember,
    createCreator,
    createName: createName.trim(),
    listMember,
    listSignature,
  };
}
