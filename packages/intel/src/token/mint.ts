/**
 * SPL Token and Token-2022 mint decoding and two-endpoint verified chain reads.
 * Pure browser-safe TypeScript: zero Node built-ins and zero external runtime decoders.
 */
import type { AccountInfo, Address, ReadOptions, Rpc, U64, VerifiedRead } from "@opensquadron/contracts";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@opensquadron/contracts";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const MINT_BASE_SIZE = 82;
const ACCOUNT_BASE_SIZE = 165;
const ACCOUNT_TYPE_MINT = 1;
const TLV_HEADER_SIZE = 4;

/** SPL Token-2022 mint extension discriminants (u16 LE). */
export const TOKEN_2022_EXTENSION = {
  Uninitialized: 0,
  TransferFeeConfig: 1,
  MintCloseAuthority: 3,
  ConfidentialTransferMint: 4,
  DefaultAccountState: 6,
  NonTransferable: 9,
  InterestBearingConfig: 10,
  PermanentDelegate: 12,
  TransferHook: 14,
  ConfidentialTransferFeeConfig: 16,
  MetadataPointer: 18,
  TokenMetadata: 19,
  GroupPointer: 20,
  TokenGroup: 21,
  GroupMemberPointer: 22,
  TokenGroupMember: 23,
  ScaledUiAmountConfig: 25,
  PausableConfig: 26,
  PermissionedBurn: 28,
} as const;

const EXTENSION_NAMES: Readonly<Record<number, string>> = {
  [TOKEN_2022_EXTENSION.TransferFeeConfig]: "transferFeeConfig",
  [TOKEN_2022_EXTENSION.MintCloseAuthority]: "mintCloseAuthority",
  [TOKEN_2022_EXTENSION.ConfidentialTransferMint]: "confidentialTransferMint",
  [TOKEN_2022_EXTENSION.DefaultAccountState]: "defaultAccountState",
  [TOKEN_2022_EXTENSION.NonTransferable]: "nonTransferable",
  [TOKEN_2022_EXTENSION.InterestBearingConfig]: "interestBearingConfig",
  [TOKEN_2022_EXTENSION.PermanentDelegate]: "permanentDelegate",
  [TOKEN_2022_EXTENSION.TransferHook]: "transferHook",
  [TOKEN_2022_EXTENSION.ConfidentialTransferFeeConfig]: "confidentialTransferFeeConfig",
  [TOKEN_2022_EXTENSION.MetadataPointer]: "metadataPointer",
  [TOKEN_2022_EXTENSION.TokenMetadata]: "tokenMetadata",
  [TOKEN_2022_EXTENSION.GroupPointer]: "groupPointer",
  [TOKEN_2022_EXTENSION.TokenGroup]: "tokenGroup",
  [TOKEN_2022_EXTENSION.GroupMemberPointer]: "groupMemberPointer",
  [TOKEN_2022_EXTENSION.TokenGroupMember]: "tokenGroupMember",
  [TOKEN_2022_EXTENSION.ScaledUiAmountConfig]: "scaledUiAmountConfig",
  [TOKEN_2022_EXTENSION.PausableConfig]: "pausableConfig",
  [TOKEN_2022_EXTENSION.PermissionedBurn]: "permissionedBurn",
};

export type TokenProgramKind = "spl-token" | "token-2022";

export interface TransferFeeEpochConfig {
  epoch: U64;
  maximumFee: U64;
  basisPoints: number;
}

export interface TransferFeeConfigState {
  transferFeeConfigAuthority: Address | null;
  withdrawWithheldAuthority: Address | null;
  withheldAmount: U64;
  olderTransferFee: TransferFeeEpochConfig;
  newerTransferFee: TransferFeeEpochConfig;
}

export interface TransferHookState {
  authority: Address | null;
  programId: Address | null;
}

export interface PausableConfigState {
  authority: Address | null;
  paused: boolean;
}

export type DefaultAccountStateKind = "uninitialized" | "initialized" | "frozen";

export interface Token2022Extensions {
  /** Extension names in on-chain TLV order (`unknown:<id>` for unrecognised ids). */
  names: string[];
  transferFeeConfig?: TransferFeeConfigState;
  transferHook?: TransferHookState;
  permanentDelegate?: Address | null;
  mintCloseAuthority?: Address | null;
  defaultAccountState?: DefaultAccountStateKind;
  nonTransferable: boolean;
  pausableConfig?: PausableConfigState;
  permissionedBurnAuthority?: Address | null;
}

export interface OnchainMint {
  mint: Address;
  tokenProgram: Address;
  programKind: TokenProgramKind;
  mintAuthority: Address | null;
  freezeAuthority: Address | null;
  supply: U64;
  decimals: number;
  isInitialized: boolean;
  slot: number;
  extensions: Token2022Extensions;
}

export type OnchainMintRead =
  | { status: "ok"; mint: OnchainMint; read: VerifiedRead; observedAt: number }
  | { status: "mismatch"; read: VerifiedRead; observedAt: number; reason: string }
  | { status: "missing"; read: VerifiedRead; observedAt: number; reason: string }
  | { status: "invalid"; read?: VerifiedRead; observedAt: number; reason: string }
  | { status: "error"; observedAt: number; reason: string };

/** Strip credentials, paths and query parameters from an endpoint URL before placing it in a finding. */
export function publicOrigin(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "invalid-endpoint";
    return url.origin;
  } catch {
    return "invalid-endpoint";
  }
}

export function endpointHost(endpoint: string): string | undefined {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.hostname.replace(/\.$/, "").toLowerCase()
      : undefined;
  } catch {
    return undefined;
  }
}

export function hasDistinctHosts(endpoints: readonly [string, string]): boolean {
  const a = endpointHost(endpoints[0]);
  const b = endpointHost(endpoints[1]);
  return !!a && !!b && a !== b;
}

export function sanitizeVerifiedRead(read: VerifiedRead): VerifiedRead {
  return {
    match: read.match,
    endpoints: [publicOrigin(read.endpoints[0]), publicOrigin(read.endpoints[1])],
    accounts: read.accounts.map((a) => ({ address: a.address, dataHash: a.dataHash, slot: a.slot })),
  };
}

/** Strict base58 encoder for raw byte slices (32-byte public keys). */
export function encodeBase58(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let value = 0n;
  for (let i = zeros; i < bytes.length; i++) value = (value << 8n) + BigInt(bytes[i]!);
  let digits = "";
  while (value > 0n) {
    digits = BASE58_ALPHABET[Number(value % 58n)]! + digits;
    value /= 58n;
  }
  return "1".repeat(zeros) + digits;
}

function decodeBase64(dataB64: string): Uint8Array {
  try {
    const binary = atob(dataB64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    throw new Error("Invalid base64 mint account data");
  }
}

function isZeroKey(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) return false;
  return true;
}

function optionalNonZeroPubkey(bytes: Uint8Array, offset: number): Address | null {
  const slice = bytes.subarray(offset, offset + 32);
  if (slice.length !== 32) throw new Error("Truncated public key in Token-2022 extension");
  return isZeroKey(slice) ? null : encodeBase58(slice);
}

function parseTransferFee(view: DataView, offset: number): TransferFeeEpochConfig {
  return {
    epoch: view.getBigUint64(offset, true).toString(),
    maximumFee: view.getBigUint64(offset + 8, true).toString(),
    basisPoints: view.getUint16(offset + 16, true),
  };
}

function parseDefaultAccountState(byte: number): DefaultAccountStateKind {
  if (byte === 0) return "uninitialized";
  if (byte === 1) return "initialized";
  if (byte === 2) return "frozen";
  throw new Error("Invalid Token-2022 DefaultAccountState value");
}

function parseExtensions(data: Uint8Array): Token2022Extensions {
  const extensions: Token2022Extensions = { names: [], nonTransferable: false };
  if (data.length === MINT_BASE_SIZE) return extensions;
  if (data.length < ACCOUNT_BASE_SIZE + 1 || data[ACCOUNT_BASE_SIZE] !== ACCOUNT_TYPE_MINT) {
    throw new Error("Invalid Token-2022 mint extension header");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let offset = ACCOUNT_BASE_SIZE + 1;
  while (offset < data.length) {
    const remaining = data.length - offset;
    if (remaining < TLV_HEADER_SIZE) {
      // Token-2022 pads a 355-byte mint (MULTISIG_SIZE collision) with 2 zero bytes.
      for (let i = offset; i < data.length; i++) {
        if (data[i] !== 0) throw new Error("Truncated Token-2022 TLV header");
      }
      break;
    }
    const extType = view.getUint16(offset, true);
    const extLen = view.getUint16(offset + 2, true);
    if (extType === TOKEN_2022_EXTENSION.Uninitialized) {
      if (extLen !== 0) throw new Error("Nonzero length on uninitialized Token-2022 TLV entry");
      for (let i = offset + TLV_HEADER_SIZE; i < data.length; i++) {
        if (data[i] !== 0) throw new Error("Nonzero trailing bytes after uninitialized Token-2022 TLV");
      }
      break;
    }
    const bodyStart = offset + TLV_HEADER_SIZE;
    const bodyEnd = bodyStart + extLen;
    if (bodyEnd > data.length) throw new Error("Truncated Token-2022 TLV payload");

    const name = EXTENSION_NAMES[extType] ?? `unknown:${extType}`;
    extensions.names.push(name);

    const body = data.subarray(bodyStart, bodyEnd);
    const bodyView = new DataView(data.buffer, data.byteOffset + bodyStart, extLen);
    switch (extType) {
      case TOKEN_2022_EXTENSION.TransferFeeConfig: {
        if (extLen < 108) throw new Error("Truncated TransferFeeConfig extension");
        extensions.transferFeeConfig = {
          transferFeeConfigAuthority: optionalNonZeroPubkey(body, 0),
          withdrawWithheldAuthority: optionalNonZeroPubkey(body, 32),
          withheldAmount: bodyView.getBigUint64(64, true).toString(),
          olderTransferFee: parseTransferFee(bodyView, 72),
          newerTransferFee: parseTransferFee(bodyView, 90),
        };
        break;
      }
      case TOKEN_2022_EXTENSION.TransferHook: {
        if (extLen < 64) throw new Error("Truncated TransferHook extension");
        extensions.transferHook = {
          authority: optionalNonZeroPubkey(body, 0),
          programId: optionalNonZeroPubkey(body, 32),
        };
        break;
      }
      case TOKEN_2022_EXTENSION.PermanentDelegate: {
        if (extLen < 32) throw new Error("Truncated PermanentDelegate extension");
        extensions.permanentDelegate = optionalNonZeroPubkey(body, 0);
        break;
      }
      case TOKEN_2022_EXTENSION.MintCloseAuthority: {
        if (extLen < 32) throw new Error("Truncated MintCloseAuthority extension");
        extensions.mintCloseAuthority = optionalNonZeroPubkey(body, 0);
        break;
      }
      case TOKEN_2022_EXTENSION.DefaultAccountState: {
        if (extLen < 1) throw new Error("Truncated DefaultAccountState extension");
        extensions.defaultAccountState = parseDefaultAccountState(body[0]!);
        break;
      }
      case TOKEN_2022_EXTENSION.NonTransferable: {
        extensions.nonTransferable = true;
        break;
      }
      case TOKEN_2022_EXTENSION.PausableConfig: {
        if (extLen < 33) throw new Error("Truncated PausableConfig extension");
        extensions.pausableConfig = {
          authority: optionalNonZeroPubkey(body, 0),
          paused: body[32] !== 0,
        };
        break;
      }
      case TOKEN_2022_EXTENSION.PermissionedBurn: {
        if (extLen < 32) throw new Error("Truncated PermissionedBurn extension");
        extensions.permissionedBurnAuthority = optionalNonZeroPubkey(body, 0);
        break;
      }
      default:
        break;
    }
    offset = bodyEnd;
  }
  return extensions;
}

/** Decode an SPL Token or Token-2022 mint account from raw account bytes. */
export function decodeMintAccount(info: AccountInfo): OnchainMint {
  if (info.owner !== TOKEN_PROGRAM_ID && info.owner !== TOKEN_2022_PROGRAM_ID) {
    throw new Error("Account is not owned by SPL Token or Token-2022");
  }
  if (info.executable) throw new Error("Mint account must not be executable");
  const data = decodeBase64(info.dataB64);
  if (data.length < MINT_BASE_SIZE) throw new Error("Mint account data too short");
  if (info.owner === TOKEN_PROGRAM_ID && data.length !== MINT_BASE_SIZE) {
    throw new Error("SPL Token mint account must be exactly 82 bytes");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const mintAuthorityOption = view.getUint32(0, true);
  if (mintAuthorityOption !== 0 && mintAuthorityOption !== 1) {
    throw new Error("Invalid mint authority option flag");
  }
  const supply = view.getBigUint64(36, true).toString();
  const decimals = data[44]!;
  const isInitializedByte = data[45]!;
  if (isInitializedByte !== 1) throw new Error("Mint account is not initialized");
  const freezeAuthorityOption = view.getUint32(46, true);
  if (freezeAuthorityOption !== 0 && freezeAuthorityOption !== 1) {
    throw new Error("Invalid freeze authority option flag");
  }

  const mintAuthority = mintAuthorityOption === 1 ? encodeBase58(data.subarray(4, 36)) : null;
  const freezeAuthority = freezeAuthorityOption === 1 ? encodeBase58(data.subarray(50, 82)) : null;
  const extensions = info.owner === TOKEN_2022_PROGRAM_ID
    ? parseExtensions(data)
    : { names: [], nonTransferable: false };

  return {
    mint: info.address,
    tokenProgram: info.owner,
    programKind: info.owner === TOKEN_2022_PROGRAM_ID ? "token-2022" : "spl-token",
    mintAuthority,
    freezeAuthority,
    supply,
    decimals,
    isInitialized: true,
    slot: info.slot,
    extensions,
  };
}

/**
 * Read a mint account through the product's own RPC layer from two independent endpoints,
 * compared byte for byte. Never throws: failures and mismatches are typed outcomes so callers
 * can emit a `review` or unacknowledgeable `stop` finding.
 */
export async function readOnchainMint(
  rpc: Pick<Rpc, "readVerified">,
  mint: Address,
  options: { readOptions?: ReadOptions; now?: () => number } = {},
): Promise<OnchainMintRead> {
  const now = options.now ?? Date.now;
  let result: { accounts: (AccountInfo | null)[]; read: VerifiedRead };
  try {
    result = await rpc.readVerified([mint], options.readOptions);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const reason = /two independent/i.test(message)
      ? "endpointsNotIndependent"
      : /slot gap/i.test(message)
        ? "slotGapExceeded"
        : "rpcReadFailed";
    return { status: "error", observedAt: now(), reason };
  }
  const observedAt = now();
  const safeRead = sanitizeVerifiedRead(result.read);
  const complete = result.read.accounts.length === 1
    && result.read.accounts[0]!.address === mint
    && /^[0-9a-f]{64}$/.test(result.read.accounts[0]!.dataHash)
    && Number.isSafeInteger(result.read.accounts[0]!.slot)
    && result.read.accounts[0]!.slot >= 0;

  if (!result.read.match || !hasDistinctHosts(result.read.endpoints) || !complete) {
    const reason = !result.read.match
      ? "endpointMismatch"
      : !hasDistinctHosts(result.read.endpoints)
        ? "endpointsNotIndependent"
        : "incompleteVerifiedRead";
    return { status: "mismatch", read: safeRead, observedAt, reason };
  }

  const account = result.accounts[0];
  if (!account) {
    return { status: "missing", read: safeRead, observedAt, reason: "mintAccountNotFound" };
  }
  if (account.address !== mint) {
    return { status: "invalid", read: safeRead, observedAt, reason: "mintAddressMismatch" };
  }
  try {
    const decoded = decodeMintAccount(account);
    return { status: "ok", mint: decoded, read: safeRead, observedAt };
  } catch {
    return { status: "invalid", read: safeRead, observedAt, reason: "invalidMintAccount" };
  }
}
