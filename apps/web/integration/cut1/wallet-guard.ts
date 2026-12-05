/**
 * Local transaction verifier and guarded Playwright Wallet-Standard bridge for Cut 1.
 *
 * Three wallet behaviors:
 * - `non-member` (`--mode read`): in-memory throwaway keypair; unconditionally refuses to sign.
 * - `dry-refuse` (`--mode dry`): real member public key (no secret key loaded); decodes and checks
 *   every wallet request against the planned rehearsal action, records the exact message & verdict,
 *   then ALWAYS refuses to sign.
 * - `live-guarded` (`--mode live`): loads Ed25519 keypair from a file path strictly in Node (never
 *   entering the browser); verifies the wire bytes locally with `@opensquadron/txcheck`,
 *   `@opensquadron/decode`, `@opensquadron/venue-jupiter`, and spend caps; invokes `beforeSign`
 *   (which writes the journal BEFORE signing); signs ONLY on 100% pass; verifies the message bytes
 *   were untouched and fee payer signed; invokes `afterSign`.
 */
import { readFileSync } from "node:fs";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { Page } from "@playwright/test";
import type {
  Address,
  DecodedAction,
  Exact,
  PreparedTx,
  PreparedTxPurpose,
  RiskFlag,
  SignAction,
  SignIntent,
  U64,
} from "@opensquadron/contracts";
import { createDecoderRegistry, decodeStoredMessage, describe } from "@opensquadron/decode";
import { compare } from "@opensquadron/risk";
import {
  decodeTransactionAccount,
  decodeVaultMessage,
  PACKET_DATA_SIZE,
  parseTransaction,
  sha256Hex,
  SIGN_ACTION_PURPOSES,
  SQUADS_PROGRAM_ID,
  squadsInstructionName,
  verifyPrepared,
} from "@opensquadron/txcheck";
import type { CheckedTx, SquadsInstructionName } from "@opensquadron/txcheck";
import {
  decode as decodeJupiter,
  JUPITER_CUSTODIES,
  JUPITER_POOL,
  JUPITER_PROGRAM_ID,
} from "@opensquadron/venue-jupiter";
import { encodeBase58 } from "../../e2e/support/wallet.ts";
import { assertOpenActionWithinCaps, CapViolationError } from "./caps.ts";
import type { SpendCaps } from "./config.ts";

const COMPUTE_BUDGET_PROGRAM_ID: Address = "ComputeBudget111111111111111111111111111111";

export type ExpectedWalletStepKind = "open.create" | "close.create" | "approve" | "execute";

export interface ExpectedWalletAction {
  readonly kind: ExpectedWalletStepKind;
  readonly multisig: Address;
  readonly vault: Address;
  readonly vaultIndex: number;
  readonly signer: Address;
  readonly proposalIndex: U64;
  readonly expectedInnerKind: "perp.open" | "perp.close";
  readonly expectedMarket?: "SOL";
  readonly expectedSide?: "short";
  readonly expectedPositionAccount?: Address;
  readonly expectedNotionalUsd?: Exact;
  readonly expectedCollateralUsd?: Exact;
  readonly expectedLimitPrice?: Exact;
  /** Independently verified on-chain VaultTransaction account bytes (required for approve/execute). */
  readonly transactionAccount?: Uint8Array;
  readonly caps: SpendCaps;
}

export interface WalletWordingLine {
  readonly key: string;
  readonly title: string;
  readonly lines: readonly string[];
}

export interface WalletVerificationPass {
  readonly ok: true;
  readonly messageHash: string;
  readonly wireSha256: string;
  readonly size: number;
  readonly feePayer: Address;
  readonly signers: readonly Address[];
  readonly action: SignAction;
  readonly proposalIndex: U64;
  readonly squadsInstructions: readonly SquadsInstructionName[];
  readonly priorityFeeLamports: U64;
  readonly decodedActions: readonly DecodedAction[];
  readonly flags: readonly RiskFlag[];
  readonly wording: readonly WalletWordingLine[];
  readonly checked: CheckedTx;
}

export interface WalletVerificationRefusal {
  readonly ok: false;
  readonly code: string;
  readonly reason: string;
  readonly messageHash: string | null;
  readonly wireSha256: string;
  readonly size: number;
  readonly decodedActions?: readonly DecodedAction[];
  readonly wording?: readonly WalletWordingLine[];
}

export type WalletVerificationResult = WalletVerificationPass | WalletVerificationRefusal;

export interface RecordedWalletRequest {
  readonly at: string;
  readonly signer: Address;
  readonly expectedKind: ExpectedWalletStepKind | "none";
  readonly verification: WalletVerificationResult;
  readonly signed: boolean;
  readonly signature?: string;
  readonly refusedReason?: string;
}

export class WalletGuardRefusalError extends Error {
  readonly code: string;
  readonly verification?: WalletVerificationResult;
  constructor(code: string, message: string, verification?: WalletVerificationResult) {
    super(message);
    this.name = "WalletGuardRefusalError";
    this.code = code;
    this.verification = verification;
  }
}

/** Derives the deterministic Jupiter Perps SOL-short Position PDA for `vault`. */
export function jupiterSolShortPositionPda(vault: Address): Address {
  const [pda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("position"),
      new PublicKey(vault).toBuffer(),
      new PublicKey(JUPITER_POOL).toBuffer(),
      new PublicKey(JUPITER_CUSTODIES.SOL).toBuffer(),
      new PublicKey(JUPITER_CUSTODIES.USDC).toBuffer(),
      Buffer.from([2]), // Short
    ],
    new PublicKey(JUPITER_PROGRAM_ID),
  );
  return pda.toBase58();
}

function jupiterRegistry() {
  return createDecoderRegistry().register(JUPITER_PROGRAM_ID, (ix) => {
    const action = decodeJupiter(ix);
    return action ? { actions: [action], flags: [] } : null;
  });
}

function renderWording(actions: readonly DecodedAction[]): WalletWordingLine[] {
  return actions.map((a) => {
    const d = describe(a);
    return { key: d.key, title: d.title, lines: [...d.lines] };
  });
}

/**
 * Extracts `vault_transaction_create` compact `transaction_message` bytes from instruction data:
 * [8-byte disc][u8 vault_index][u8 ephemeral_signers][u32 LE len][len bytes message][Option<String> memo].
 */
function extractVaultCreateMessage(ixData: Uint8Array): Uint8Array {
  if (ixData.length < 14) {
    throw new WalletGuardRefusalError("MALFORMED_CREATE_IX", "vault_transaction_create data too short");
  }
  const view = new DataView(ixData.buffer, ixData.byteOffset, ixData.byteLength);
  const len = view.getUint32(10, true);
  if (14 + len > ixData.length) {
    throw new WalletGuardRefusalError("MALFORMED_CREATE_IX", "vault_transaction_create message length out of bounds");
  }
  return ixData.subarray(14, 14 + len);
}

/**
 * Extracts `proposal_create` transaction_index u64 LE from instruction data:
 * [8-byte disc][u64 LE transaction_index][u8 draft].
 */
function extractProposalCreateIndex(ixData: Uint8Array): U64 {
  if (ixData.length < 16) {
    throw new WalletGuardRefusalError("MALFORMED_PROPOSAL_IX", "proposal_create data too short");
  }
  const view = new DataView(ixData.buffer, ixData.byteOffset, ixData.byteLength);
  return view.getBigUint64(8, true).toString();
}

function extractComputeParams(parsed: ReturnType<typeof parseTransaction>): {
  computeUnitLimit: number;
  heapBytes?: number;
} {
  let computeUnitLimit = 0;
  let heapBytes: number | undefined;
  for (const ix of parsed.message.instructions) {
    const programId = parsed.message.staticKeys[ix.programIdIndex];
    if (programId !== COMPUTE_BUDGET_PROGRAM_ID) continue;
    const d = ix.data;
    if (d.length === 5 && d[0] === 2) {
      computeUnitLimit = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(1, true);
    } else if (d.length === 5 && d[0] === 1) {
      heapBytes = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(1, true);
    }
  }
  return heapBytes === undefined ? { computeUnitLimit } : { computeUnitLimit, heapBytes };
}

function purposeFor(action: SignAction): PreparedTxPurpose {
  return SIGN_ACTION_PURPOSES[action];
}

/**
 * Decodes and verifies a raw base64 wire transaction handed to the wallet against `expected`.
 * Rejects any mismatch in multisig, signer, Squads instruction sequence, inner decoded action,
 * position PDA, price/notional/collateral expectations, unknown programs, or spend caps.
 */
export function inspectAndVerifyWalletRequest(
  txB64: string,
  expected: ExpectedWalletAction,
): WalletVerificationResult {
  let rawBytes: Uint8Array;
  try {
    rawBytes = Uint8Array.from(Buffer.from(txB64, "base64"));
  } catch {
    return {
      ok: false,
      code: "INVALID_BASE64",
      reason: "Wallet request is not valid base64",
      messageHash: null,
      wireSha256: sha256Hex(new TextEncoder().encode(txB64)),
      size: 0,
    };
  }
  const wireSha256 = sha256Hex(rawBytes);
  const size = rawBytes.length;

  const fail = (
    code: string,
    reason: string,
    messageHash: string | null,
    decodedActions?: readonly DecodedAction[],
  ): WalletVerificationRefusal => ({
    ok: false,
    code,
    reason,
    messageHash,
    wireSha256,
    size,
    ...(decodedActions ? { decodedActions, wording: renderWording(decodedActions) } : {}),
  });

  if (size === 0 || size > PACKET_DATA_SIZE) {
    return fail("PACKET_SIZE_INVALID", `Serialized transaction size ${size} is out of bounds (1..${PACKET_DATA_SIZE})`, null);
  }

  let parsed: ReturnType<typeof parseTransaction>;
  let messageHash: string;
  try {
    parsed = parseTransaction(rawBytes);
    const vtx = VersionedTransaction.deserialize(rawBytes);
    messageHash = sha256Hex(vtx.message.serialize());
  } catch (e) {
    return fail("WIRE_DECODE_FAILED", `Could not decode Solana transaction: ${e instanceof Error ? e.message : String(e)}`, null);
  }

  // Classify outer instructions.
  const squadsNames: SquadsInstructionName[] = [];
  const squadsIxs: { name: SquadsInstructionName; data: Uint8Array }[] = [];
  const preludePrograms: Address[] = [];

  for (const ix of parsed.message.instructions) {
    const programId = parsed.message.staticKeys[ix.programIdIndex];
    if (!programId) {
      return fail("LOOKUP_PROGRAM_ID", "Outer transaction references an unresolved program ID", messageHash);
    }
    if (programId === COMPUTE_BUDGET_PROGRAM_ID) continue;
    if (programId === SQUADS_PROGRAM_ID) {
      const name = squadsInstructionName(ix.data);
      if (!name) {
        return fail("UNKNOWN_SQUADS_IX", "Outer transaction contains an unrecognized Squads instruction", messageHash);
      }
      squadsNames.push(name);
      squadsIxs.push({ name, data: ix.data });
    } else {
      preludePrograms.push(programId);
    }
  }

  // Match allowed Squads instruction sequence for the expected Cut 1 step.
  let signAction: SignAction;
  if (expected.kind === "open.create" || expected.kind === "close.create") {
    if (
      squadsNames.length === 3 &&
      squadsNames[0] === "vault_transaction_create" &&
      squadsNames[1] === "proposal_create" &&
      squadsNames[2] === "proposal_approve"
    ) {
      signAction = "vault.createAndApprove";
    } else if (
      squadsNames.length === 2 &&
      squadsNames[0] === "vault_transaction_create" &&
      squadsNames[1] === "proposal_create"
    ) {
      signAction = "vault.create";
    } else {
      return fail(
        "UNEXPECTED_SQUADS_SEQUENCE",
        `Expected vault create+proposal(+approve) for ${expected.kind}, got [${squadsNames.join(", ")}]`,
        messageHash,
      );
    }
  } else if (expected.kind === "approve") {
    if (squadsNames.length !== 1 || squadsNames[0] !== "proposal_approve") {
      return fail(
        "UNEXPECTED_SQUADS_SEQUENCE",
        `Expected [proposal_approve], got [${squadsNames.join(", ")}]`,
        messageHash,
      );
    }
    signAction = "approve";
  } else {
    if (squadsNames.length !== 1 || squadsNames[0] !== "vault_transaction_execute") {
      return fail(
        "UNEXPECTED_SQUADS_SEQUENCE",
        `Expected [vault_transaction_execute], got [${squadsNames.join(", ")}]`,
        messageHash,
      );
    }
    signAction = "execute";
  }

  // Extract inner compact vault message payload and verify inner decoded action BEFORE verifyPrepared.
  let compactPayload: Uint8Array;
  let txIndex: U64 = expected.proposalIndex;
  if (expected.kind === "open.create" || expected.kind === "close.create") {
    try {
      const createIx = squadsIxs.find((s) => s.name === "vault_transaction_create");
      const proposalIx = squadsIxs.find((s) => s.name === "proposal_create");
      if (!createIx || !proposalIx) {
        return fail("MISSING_CREATE_IX", "Create transaction missing vault_transaction_create or proposal_create", messageHash);
      }
      compactPayload = extractVaultCreateMessage(createIx.data);
      const declaredIdx = extractProposalCreateIndex(proposalIx.data);
      if (declaredIdx !== expected.proposalIndex) {
        return fail(
          "PROPOSAL_INDEX_MISMATCH",
          `Transaction targets proposal #${declaredIdx}, expected #${expected.proposalIndex}`,
          messageHash,
        );
      }
      txIndex = declaredIdx;
      // Validate compact vault message structure cleanly.
      decodeVaultMessage(compactPayload, 0);
    } catch (e) {
      if (e instanceof WalletGuardRefusalError) return fail(e.code, e.message, messageHash);
      return fail("INNER_MESSAGE_INVALID", `Invalid compact vault message: ${e instanceof Error ? e.message : String(e)}`, messageHash);
    }
  } else {
    if (!expected.transactionAccount) {
      return fail(
        "MISSING_TRANSACTION_ACCOUNT",
        `Cannot verify ${expected.kind} without independently read on-chain transactionAccount`,
        messageHash,
      );
    }
    try {
      const acct = decodeTransactionAccount(expected.transactionAccount);
      if (acct.kind !== "vault") {
        return fail("UNEXPECTED_TX_KIND", `Expected vault transaction account, got ${acct.kind}`, messageHash);
      }
      if (acct.multisig !== expected.multisig) {
        return fail("WRONG_MULTISIG", `Transaction account multisig ${acct.multisig} !== ${expected.multisig}`, messageHash);
      }
      if (acct.index.toString() !== expected.proposalIndex) {
        return fail(
          "PROPOSAL_INDEX_MISMATCH",
          `Transaction account index #${acct.index.toString()} !== #${expected.proposalIndex}`,
          messageHash,
        );
      }
      if (acct.vaultIndex !== expected.vaultIndex) {
        return fail(
          "WRONG_VAULT_INDEX",
          `Transaction account vaultIndex ${acct.vaultIndex} !== ${expected.vaultIndex}`,
          messageHash,
        );
      }
      compactPayload = acct.payload;
    } catch (e) {
      return fail(
        "TRANSACTION_ACCOUNT_INVALID",
        `Could not decode transaction account: ${e instanceof Error ? e.message : String(e)}`,
        messageHash,
      );
    }
  }

  // Decode inner message with repository decoder + Jupiter decoder.
  let decoded: ReturnType<typeof decodeStoredMessage>;
  try {
    decoded = decodeStoredMessage(compactPayload, {
      encoding: "compact",
      registry: jupiterRegistry(),
    });
  } catch (e) {
    return fail("INNER_DECODE_FAILED", `Failed to decode inner vault message: ${e instanceof Error ? e.message : String(e)}`, messageHash);
  }

  if (decoded.flags.some((f) => f.code === "UNKNOWN_PROGRAM")) {
    return fail("UNKNOWN_INNER_PROGRAM", "Inner vault message contains an unknown program", messageHash, decoded.actions);
  }
  const dangerous = decoded.flags.filter((f) => f.severity === "danger");
  if (dangerous.length > 0) {
    return fail(
      "DANGEROUS_INNER_FLAG",
      `Inner vault message raised danger flag(s): ${dangerous.map((f) => f.code).join(", ")}`,
      messageHash,
      decoded.actions,
    );
  }

  // Every non-helper inner action must be exactly the planned Jupiter perp open or close.
  const HELPERS = new Set(["compute.budget", "memo", "token.account.create", "account.create"]);
  const mainActions = decoded.actions.filter((a) => !HELPERS.has(a.kind));
  if (mainActions.length !== 1) {
    return fail(
      "UNEXPECTED_ACTION_COUNT",
      `Expected exactly 1 primary inner action (${expected.expectedInnerKind}), got ${mainActions.length}: [${mainActions.map((a) => a.kind).join(", ")}]`,
      messageHash,
      decoded.actions,
    );
  }
  const main = mainActions[0]!;
  if (main.kind !== expected.expectedInnerKind) {
    return fail(
      "UNEXPECTED_ACTION_KIND",
      `Expected inner action ${expected.expectedInnerKind}, got ${main.kind}`,
      messageHash,
      decoded.actions,
    );
  }
  const expectedMarket = expected.expectedMarket ?? "SOL";
  const expectedSide = expected.expectedSide ?? "short";
  const expectedPosition = expected.expectedPositionAccount ?? jupiterSolShortPositionPda(expected.vault);

  if (main.venue !== "jupiter") {
    return fail("UNEXPECTED_VENUE", `Expected Jupiter venue, got ${main.venue}`, messageHash, decoded.actions);
  }
  if (main.market !== expectedMarket) {
    return fail("UNEXPECTED_MARKET", `Expected market ${expectedMarket}, got ${main.market}`, messageHash, decoded.actions);
  }
  if (main.side !== expectedSide) {
    return fail("UNEXPECTED_SIDE", `Expected side ${expectedSide}, got ${main.side}`, messageHash, decoded.actions);
  }
  if (main.account !== expectedPosition) {
    return fail(
      "UNEXPECTED_POSITION_PDA",
      `Inner action targets position ${main.account}, expected rehearsal vault position ${expectedPosition}`,
      messageHash,
      decoded.actions,
    );
  }

  if (main.kind === "perp.open") {
    try {
      assertOpenActionWithinCaps(main as DecodedAction & { kind: "perp.open" }, expected.caps);
    } catch (e) {
      if (e instanceof CapViolationError) {
        return fail(e.code, e.message, messageHash, decoded.actions);
      }
      throw e;
    }
    if (expected.expectedNotionalUsd !== undefined && (!main.sizeUsd || compare(main.sizeUsd, expected.expectedNotionalUsd) !== 0)) {
      return fail(
        "PLANNED_NOTIONAL_MISMATCH",
        `Inner perp.open sizeUsd ${String(main.sizeUsd)} does not match planned ${expected.expectedNotionalUsd}`,
        messageHash,
        decoded.actions,
      );
    }
    if (
      expected.expectedCollateralUsd !== undefined &&
      (!main.collateral || compare(main.collateral.amount, expected.expectedCollateralUsd) !== 0)
    ) {
      return fail(
        "PLANNED_COLLATERAL_MISMATCH",
        `Inner perp.open collateral ${String(main.collateral?.amount)} does not match planned ${expected.expectedCollateralUsd}`,
        messageHash,
        decoded.actions,
      );
    }
  }
  if (expected.expectedLimitPrice !== undefined && compare(main.limitPrice, expected.expectedLimitPrice) !== 0) {
    return fail(
      "PLANNED_LIMIT_PRICE_MISMATCH",
      `Inner ${main.kind} limitPrice ${main.limitPrice} does not match planned ${expected.expectedLimitPrice}`,
      messageHash,
      decoded.actions,
    );
  }

  // Run repository's own `verifyPrepared` against expected intent + priority fee cap.
  const { computeUnitLimit, heapBytes } = extractComputeParams(parsed);
  const syntheticPrepared: PreparedTx = {
    txB64,
    purpose: purposeFor(signAction),
    multisig: expected.multisig,
    transactionIndex: txIndex,
    feePayer: expected.signer,
    requiredSigners: [expected.signer],
    squadsInstructions: [...squadsNames],
    preludePrograms: [...preludePrograms],
    computeUnitLimit,
    ...(heapBytes !== undefined ? { heapBytes } : {}),
    lastValidBlockHeight: 0,
  };
  const intent: SignIntent = {
    action: signAction,
    multisig: expected.multisig,
    vaultIndex: expected.vaultIndex,
    transactionIndex: txIndex,
    payloadHash: sha256Hex(compactPayload),
  };

  const vp = verifyPrepared(syntheticPrepared, expected.signer, intent, {
    ...(expected.transactionAccount ? { transactionAccount: expected.transactionAccount } : {}),
    maxPriorityFeeLamports: BigInt(expected.caps.maxPriorityFeeLamports),
  });
  if (!vp.ok) {
    return fail(
      `TXCHECK_${vp.refusal.code.toUpperCase()}`,
      `verifyPrepared refused transaction: ${vp.refusal.code}: ${vp.refusal.detail}`,
      messageHash,
      decoded.actions,
    );
  }

  return {
    ok: true,
    messageHash,
    wireSha256,
    size: vp.tx.size,
    feePayer: vp.tx.feePayer,
    signers: vp.tx.signers,
    action: vp.tx.action,
    proposalIndex: txIndex,
    squadsInstructions: vp.tx.squads.map((s) => s.name),
    priorityFeeLamports: vp.tx.computeBudget.priorityFeeLamports,
    decodedActions: decoded.actions,
    flags: decoded.flags,
    wording: renderWording(decoded.actions),
    checked: vp.tx,
  };
}

/** Loads a Solana JSON keypair file strictly from disk at run time without ever echoing bytes. */
export function loadKeypairFromFile(filePath: string, label: string): Keypair {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8").trim();
  } catch {
    throw new WalletGuardRefusalError("KEY_FILE_UNREADABLE", `Cannot read ${label} key file at ${filePath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WalletGuardRefusalError("KEY_FILE_INVALID", `${label} key file is not valid JSON`);
  }
  if (
    !Array.isArray(parsed) ||
    (parsed.length !== 64 && parsed.length !== 32) ||
    !parsed.every((v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 255)
  ) {
    throw new WalletGuardRefusalError("KEY_FILE_INVALID", `${label} key file must contain a 32- or 64-byte integer array`);
  }
  const bytes = Uint8Array.from(parsed);
  try {
    return bytes.length === 64 ? Keypair.fromSecretKey(bytes) : Keypair.fromSeed(bytes);
  } catch {
    throw new WalletGuardRefusalError("KEY_FILE_INVALID", `${label} key file bytes do not form a valid Ed25519 keypair`);
  }
}

export type WalletBehavior =
  | { readonly kind: "non-member"; readonly publicKey: Address }
  | { readonly kind: "dry-refuse"; readonly publicKey: Address }
  | {
      readonly kind: "live-guarded";
      readonly signer: Keypair;
      readonly beforeSign?: (verified: WalletVerificationPass) => Promise<void> | void;
      readonly afterSign?: (verified: WalletVerificationPass, signature: string) => Promise<void> | void;
    };

export interface GuardedWalletHandle {
  readonly address: Address;
  readonly name: string;
  readonly requests: RecordedWalletRequest[];
  setExpected(expected: ExpectedWalletAction | null): void;
  /** Direct Node-side handler (also called by Playwright bridge and offline unit tests). */
  handleSignRequest(txB64: string): Promise<{ signedB64: string; signature: string }>;
}

/**
 * Pure Node controller for a guarded wallet stub. Usable both behind Playwright's `exposeFunction`
 * and directly in offline unit tests.
 */
export function createGuardedWalletController(
  behavior: WalletBehavior,
  name: string,
): GuardedWalletHandle {
  const address = behavior.kind === "live-guarded" ? behavior.signer.publicKey.toBase58() : behavior.publicKey;
  const requests: RecordedWalletRequest[] = [];
  let expected: ExpectedWalletAction | null = null;

  async function handleSignRequest(txB64: string): Promise<{ signedB64: string; signature: string }> {
    const at = new Date().toISOString();
    if (behavior.kind === "non-member") {
      const refusal: WalletVerificationRefusal = {
        ok: false,
        code: "READ_MODE_NO_SIGN",
        reason: "Read mode non-member wallet refuses all signing requests",
        messageHash: null,
        wireSha256: sha256Hex(Buffer.from(txB64, "base64")),
        size: Buffer.from(txB64, "base64").length,
      };
      requests.push({ at, signer: address, expectedKind: "none", verification: refusal, signed: false, refusedReason: refusal.reason });
      throw new WalletGuardRefusalError(refusal.code, refusal.reason, refusal);
    }

    if (!expected) {
      const refusal: WalletVerificationRefusal = {
        ok: false,
        code: "NO_PLANNED_ACTION",
        reason: "Wallet received an unexpected signTransaction request with no planned action armed",
        messageHash: null,
        wireSha256: sha256Hex(Buffer.from(txB64, "base64")),
        size: Buffer.from(txB64, "base64").length,
      };
      requests.push({ at, signer: address, expectedKind: "none", verification: refusal, signed: false, refusedReason: refusal.reason });
      throw new WalletGuardRefusalError(refusal.code, refusal.reason, refusal);
    }

    if (expected.signer !== address) {
      const refusal: WalletVerificationRefusal = {
        ok: false,
        code: "WRONG_WALLET_IDENTITY",
        reason: `Active wallet ${address} does not match expected signer ${expected.signer}`,
        messageHash: null,
        wireSha256: sha256Hex(Buffer.from(txB64, "base64")),
        size: Buffer.from(txB64, "base64").length,
      };
      requests.push({ at, signer: address, expectedKind: expected.kind, verification: refusal, signed: false, refusedReason: refusal.reason });
      throw new WalletGuardRefusalError(refusal.code, refusal.reason, refusal);
    }

    const verification = inspectAndVerifyWalletRequest(txB64, expected);
    if (!verification.ok) {
      requests.push({
        at,
        signer: address,
        expectedKind: expected.kind,
        verification,
        signed: false,
        refusedReason: `${verification.code}: ${verification.reason}`,
      });
      throw new WalletGuardRefusalError(verification.code, verification.reason, verification);
    }

    if (behavior.kind === "dry-refuse") {
      const reason = "Dry-run signer stub verified the message and refused to sign as configured";
      requests.push({
        at,
        signer: address,
        expectedKind: expected.kind,
        verification,
        signed: false,
        refusedReason: `DRY_RUN_REFUSE_SIGN: ${reason}`,
      });
      throw new WalletGuardRefusalError("DRY_RUN_REFUSE_SIGN", reason, verification);
    }

    // Live guarded signing: write journal BEFORE signing, verify message unchanged after signing.
    if (behavior.beforeSign) {
      await behavior.beforeSign(verification);
    }

    const tx = VersionedTransaction.deserialize(verification.checked.bytes);
    const beforeMsg = tx.message.serialize();
    tx.sign([behavior.signer]);
    const signedBytes = tx.serialize();
    const afterTx = VersionedTransaction.deserialize(signedBytes);
    const afterMsg = afterTx.message.serialize();
    if (beforeMsg.length !== afterMsg.length || beforeMsg.some((b, i) => b !== afterMsg[i])) {
      throw new WalletGuardRefusalError("SIGNED_MESSAGE_CHANGED", "Signed message bytes differed from verified bytes", verification);
    }
    const sigBytes = tx.signatures[0];
    if (!sigBytes || sigBytes.length !== 64 || !sigBytes.some((b) => b !== 0)) {
      throw new WalletGuardRefusalError("EMPTY_SIGNATURE", "Fee payer signature slot was empty after signing", verification);
    }
    const signature = encodeBase58(sigBytes);
    const signedB64 = Buffer.from(signedBytes).toString("base64");

    if (behavior.afterSign) {
      await behavior.afterSign(verification, signature);
    }

    requests.push({
      at,
      signer: address,
      expectedKind: expected.kind,
      verification,
      signed: true,
      signature,
    });

    return { signedB64, signature };
  }

  return {
    address,
    name,
    requests,
    setExpected(next: ExpectedWalletAction | null) {
      expected = next;
    },
    handleSignRequest,
  };
}

/**
 * Registers the guarded Wallet-Standard wallet inside a Playwright page.
 * Private keys never enter the browser: signing happens strictly inside Node through `exposeFunction`.
 */
export async function attachGuardedWalletToPage(
  page: Page,
  controller: GuardedWalletHandle,
  options: { autoConnect?: boolean } = {},
): Promise<void> {
  const autoConnect = options.autoConnect ?? true;
  const bridgeName = "__osqCut1SignTx";

  await page.exposeFunction(bridgeName, async (txB64: string): Promise<string> => {
    const res = await controller.handleSignRequest(txB64);
    return res.signedB64;
  });

  await page.addInitScript(
    ({
      addr,
      walletName,
      auto,
      fnName,
    }: {
      addr: string;
      walletName: string;
      auto: boolean;
      fnName: string;
    }) => {
      const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
      const decode58 = (s: string): Uint8Array => {
        let n = 0n;
        for (const c of s) n = n * 58n + BigInt(ALPHABET.indexOf(c));
        const out = new Uint8Array(32);
        for (let i = 31; i >= 0; i--) {
          out[i] = Number(n & 0xffn);
          n >>= 8n;
        }
        return out;
      };
      const toB64 = (bytes: Uint8Array): string => {
        let s = "";
        for (const b of bytes) s += String.fromCharCode(b);
        return btoa(s);
      };
      const fromB64 = (b64: string): Uint8Array => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

      const account = {
        address: addr,
        publicKey: decode58(addr),
        chains: ["solana:mainnet", "solana:devnet"],
        features: ["solana:signTransaction"],
        label: walletName,
      };
      let connected = false;
      const listeners = new Set<(payload: unknown) => void>();

      const wallet = {
        version: "1.0.0",
        name: walletName,
        icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PHBhdGggZD0iTTggMSAxNC4yIDE0LjYgOCAxMSAxLjggMTQuNloiLz48L3N2Zz4=",
        chains: ["solana:mainnet", "solana:devnet"],
        get accounts() {
          return connected ? [account] : [];
        },
        features: {
          "standard:connect": {
            version: "1.0.0",
            connect: async () => {
              connected = true;
              for (const listener of listeners) listener({ accounts: [account] });
              return { accounts: [account] };
            },
          },
          "standard:disconnect": {
            version: "1.0.0",
            disconnect: async () => {
              connected = false;
              for (const listener of listeners) listener({ accounts: [] });
            },
          },
          "standard:events": {
            version: "1.0.0",
            on: (_event: string, listener: (payload: unknown) => void) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
          "solana:signTransaction": {
            version: "1.0.0",
            supportedTransactionVersions: ["legacy", 0],
            signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
              const hostSign = (window as unknown as Record<string, (b64: string) => Promise<string>>)[fnName]!;
              const results: { signedTransaction: Uint8Array }[] = [];
              for (const { transaction } of inputs) {
                const signedB64 = await hostSign(toB64(transaction));
                results.push({ signedTransaction: fromB64(signedB64) });
              }
              return results;
            },
          },
        },
      };

      const register = ({ register: add }: { register: (w: unknown) => void }) => add(wallet);
      try {
        window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
      } catch {
        // Listener may attach after init script runs.
      }
      window.addEventListener("wallet-standard:app-ready", (event) => register((event as CustomEvent).detail));
      if (auto) window.localStorage.setItem("opensquadron.wallet.v1", JSON.stringify(walletName));
    },
    { addr: controller.address, walletName: controller.name, auto: autoConnect, fnName: bridgeName },
  );
}
