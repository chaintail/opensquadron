/**
 * Transforms normalized Jupiter build and historical V1 output into safe Squads vault instructions:
 * strips compute-budget and tip instructions, carries validated lookup tables, refuses
 * unsafe instructions or non-vault signers, and checks message/account bounds.
 */
import type { Address, Ix } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { decodeCanonicalBase64, isValidAddress } from "./bytes.ts";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  JITO_TIP_ACCOUNTS,
  JUPITER_AGGREGATOR_PROGRAM_ID,
  MAX_SOLANA_TX_ACCOUNTS,
  MAX_SQUADS_BUFFER_BYTES,
  SwapRefusalError,
  SYSTEM_PROGRAM_ID,
  TIP_PROGRAMS,
  WSOL_MINT,
} from "./types.ts";
import type {
  JupiterApiInstruction,
  JupiterSwapInstructionsResponse,
  PreparedSwapInstructions,
} from "./types.ts";

const TOKEN_PROGRAMS: ReadonlySet<Address> = new Set<Address>([TOKEN_PROGRAM, TOKEN_2022_PROGRAM]);
/** Fixed Squads execute outer accounts (multisig, proposal, tx, member, Squads program, ComputeBudget). */
const SQUADS_EXECUTE_FIXED_ACCOUNTS = 6;

function unsafe(reason: string, extra?: { programId?: Address; account?: Address }): never {
  throw new SwapRefusalError({
    code: "UNSAFE_INSTRUCTIONS",
    message: `Refused Jupiter swap instructions: ${reason}`,
    reason,
    ...(extra?.programId ? { programId: extra.programId } : {}),
    ...(extra?.account ? { account: extra.account } : {}),
  });
}

function parseInstructionBytes(raw: JupiterApiInstruction): Uint8Array {
  if (!raw || typeof raw !== "object") unsafe("malformed instruction object");
  if (!isValidAddress(raw.programId)) unsafe(`invalid programId ${String(raw.programId)}`);
  if (!Array.isArray(raw.accounts)) unsafe("instruction missing accounts array", { programId: raw.programId });
  for (const acc of raw.accounts) {
    if (!acc || typeof acc !== "object" || !isValidAddress(acc.pubkey)) {
      unsafe("instruction carries invalid account pubkey", { programId: raw.programId });
    }
  }
  try {
    return decodeCanonicalBase64(raw.data);
  } catch {
    unsafe("instruction carries invalid base64 data", { programId: raw.programId });
  }
}

function isSystemTransferBytes(programId: Address, data: Uint8Array): bigint | null {
  if (programId !== SYSTEM_PROGRAM_ID || data.length !== 12) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0, true) !== 2) return null;
  return view.getBigUint64(4, true);
}

function isTipInstruction(raw: JupiterApiInstruction, data: Uint8Array, inOtherSection: boolean): boolean {
  if (TIP_PROGRAMS.has(raw.programId)) return true;
  if (isSystemTransferBytes(raw.programId, data) !== null) {
    const dest = raw.accounts[1]?.pubkey;
    if (dest && JITO_TIP_ACCOUNTS.has(dest)) return true;
    if (inOtherSection) return true;
  }
  if (raw.accounts.some((a) => JITO_TIP_ACCOUNTS.has(a.pubkey))) return true;
  return false;
}

function toContractIx(raw: JupiterApiInstruction): Ix {
  return {
    programId: raw.programId,
    keys: raw.accounts.map((a) => ({
      pubkey: a.pubkey,
      isSigner: Boolean(a.isSigner),
      isWritable: Boolean(a.isWritable),
    })),
    dataB64: raw.data,
  };
}

function validateVaultAtaCreate(
  raw: JupiterApiInstruction,
  data: Uint8Array,
  vault: Address,
  allowedMints: ReadonlySet<Address>,
): void {
  // Create (empty or [0]) or CreateIdempotent ([1]).
  if (data.length > 1 || (data.length === 1 && data[0] !== 0 && data[0] !== 1)) {
    unsafe("unsupported associated token setup instruction", { programId: raw.programId });
  }
  if (raw.accounts.length < 6) {
    unsafe("incomplete associated token setup accounts", { programId: raw.programId });
  }
  const payer = raw.accounts[0]!.pubkey;
  const ata = raw.accounts[1]!.pubkey;
  const owner = raw.accounts[2]!.pubkey;
  const mint = raw.accounts[3]!.pubkey;
  const systemProgram = raw.accounts[4]!.pubkey;
  const tokenProgram = raw.accounts[5]!.pubkey;

  if (payer !== vault || owner !== vault) {
    unsafe("setup ATA creation must be owned and funded by the vault", { programId: raw.programId, account: owner });
  }
  if (!allowedMints.has(mint)) {
    unsafe(`setup ATA creation targets unexpected mint ${mint}`, { programId: raw.programId, account: mint });
  }
  if (systemProgram !== SYSTEM_PROGRAM_ID || !TOKEN_PROGRAMS.has(tokenProgram)) {
    unsafe("setup ATA creation carries invalid system or token program", { programId: raw.programId });
  }
  const expectedAta = associatedTokenAddress(vault, mint, tokenProgram);
  if (ata !== expectedAta) {
    unsafe("setup ATA address does not match derived vault ATA", { programId: raw.programId, account: ata });
  }
}

function estimateInnerMessageBytes(instructions: readonly Ix[], lookupTables: readonly Address[]): number {
  const uniqueKeys = new Set<Address>();
  let ixBytes = 0;
  for (const ix of instructions) {
    uniqueKeys.add(ix.programId);
    for (const k of ix.keys) uniqueKeys.add(k.pubkey);
    const dataLen = decodeCanonicalBase64(ix.dataB64).length;
    ixBytes += 1 + 1 + ix.keys.length + 2 + dataLen;
  }
  // If lookup tables are present, non-signer non-program accounts can be compressed to 1 byte each;
  // use a realistic upper bound for buffer sizing: static keys without ALT would be 32 * uniqueKeys.size,
  // while with ALT it is much smaller. Even without ALT compression, reject only above MAX_SQUADS_BUFFER_BYTES.
  const keyBytes = lookupTables.length > 0 ? Math.min(uniqueKeys.size, 20) * 32 + uniqueKeys.size : uniqueKeys.size * 32;
  const tableBytes = lookupTables.length * 36;
  return 6 + keyBytes + ixBytes + tableBytes;
}

export interface PrepareSwapInstructionsInput {
  readonly swapResponse: JupiterSwapInstructionsResponse;
  readonly vault: Address;
  readonly sellSplMint: Address;
  readonly buySplMint: Address;
  readonly sellAmountRaw: bigint;
  readonly sellIsNativeSol: boolean;
  readonly buyIsNativeSol: boolean;
}

/**
 * Strips compute-budget and tip instructions, validates all remaining setup/swap/cleanup
 * instructions and lookup tables, and verifies account-lock and buffer size bounds.
 */
export function prepareSwapInstructions(input: PrepareSwapInstructionsInput): PreparedSwapInstructions {
  const { swapResponse, vault, sellSplMint, buySplMint, sellAmountRaw, sellIsNativeSol, buyIsNativeSol } = input;
  if (!swapResponse || typeof swapResponse !== "object") {
    unsafe("missing swap-instructions response body");
  }
  if (swapResponse.tokenLedgerInstruction) {
    unsafe("token-ledger instructions are not permitted in frozen vault swaps", {
      programId: swapResponse.tokenLedgerInstruction.programId,
    });
  }

  let computeBudgetCount = 0;
  let tipCount = 0;
  const strippedProgramIds: Address[] = [];
  const strippedAccounts: Address[] = [];

  const inspect = (
    raw: JupiterApiInstruction | null | undefined,
    role: "computeBudget" | "setup" | "swap" | "cleanup" | "other",
  ): { raw: JupiterApiInstruction; data: Uint8Array } | null => {
    if (!raw) return null;
    const data = parseInstructionBytes(raw);
    if (raw.programId === COMPUTE_BUDGET_PROGRAM_ID) {
      computeBudgetCount++;
      if (!strippedProgramIds.includes(raw.programId)) strippedProgramIds.push(raw.programId);
      return null;
    }
    if (isTipInstruction(raw, data, role === "other")) {
      tipCount++;
      if (!strippedProgramIds.includes(raw.programId)) strippedProgramIds.push(raw.programId);
      const dest = raw.accounts[1]?.pubkey;
      if (dest && !strippedAccounts.includes(dest)) strippedAccounts.push(dest);
      return null;
    }
    return { raw, data };
  };

  for (const raw of swapResponse.computeBudgetInstructions ?? []) {
    const kept = inspect(raw, "computeBudget");
    if (kept) {
      unsafe(`unexpected instruction in computeBudgetInstructions: ${kept.raw.programId}`, {
        programId: kept.raw.programId,
      });
    }
  }

  const keptWithRoles: Array<{ role: "setup" | "swap" | "cleanup"; raw: JupiterApiInstruction; data: Uint8Array }> = [];
  for (const raw of swapResponse.setupInstructions ?? []) {
    const kept = inspect(raw, "setup");
    if (kept) keptWithRoles.push({ role: "setup", ...kept });
  }
  if (!swapResponse.swapInstruction) {
    unsafe("Jupiter swap-instructions response missing swapInstruction");
  }
  const keptSwap = inspect(swapResponse.swapInstruction, "swap");
  if (!keptSwap || keptSwap.raw.programId !== JUPITER_AGGREGATOR_PROGRAM_ID) {
    unsafe(`expected Jupiter swap instruction, got ${keptSwap?.raw.programId ?? "none"}`, {
      ...(keptSwap?.raw.programId ? { programId: keptSwap.raw.programId } : {}),
    });
  }
  keptWithRoles.push({ role: "swap", ...keptSwap });

  if (swapResponse.cleanupInstruction) {
    const keptCleanup = inspect(swapResponse.cleanupInstruction, "cleanup");
    if (keptCleanup) keptWithRoles.push({ role: "cleanup", ...keptCleanup });
  }

  for (const raw of swapResponse.otherInstructions ?? []) {
    const kept = inspect(raw, "other");
    if (kept) {
      unsafe(`unexpected instruction in otherInstructions: ${kept.raw.programId}`, {
        programId: kept.raw.programId,
      });
    }
  }

  const allowedSetupMints = new Set<Address>([buySplMint]);
  if (sellIsNativeSol || buyIsNativeSol) allowedSetupMints.add(WSOL_MINT);
  const vaultWsolAta = associatedTokenAddress(vault, WSOL_MINT, TOKEN_PROGRAM);

  let wrappedSolLamports = 0n;
  let sawSyncNative = false;
  let unwrapsSol = false;

  for (const { role, raw, data } of keptWithRoles) {
    if (raw.programId === COMPUTE_BUDGET_PROGRAM_ID) {
      unsafe("compute-budget instruction survived stripping", { programId: raw.programId });
    }
    for (const acc of raw.accounts) {
      if (acc.isSigner && acc.pubkey !== vault) {
        unsafe(`unexpected signer ${acc.pubkey} in ${role} instruction`, {
          programId: raw.programId,
          account: acc.pubkey,
        });
      }
    }

    if (role === "setup") {
      if (raw.programId === ASSOCIATED_TOKEN_PROGRAM_ID) {
        validateVaultAtaCreate(raw, data, vault, allowedSetupMints);
      } else if (sellIsNativeSol) {
        const lamports = isSystemTransferBytes(raw.programId, data);
        if (lamports !== null) {
          const from = raw.accounts[0]?.pubkey;
          const to = raw.accounts[1]?.pubkey;
          if (from !== vault || to !== vaultWsolAta) {
            unsafe("SOL wrap transfer must move lamports from vault to vault WSOL ATA", {
              programId: raw.programId,
              ...(to ? { account: to } : {}),
            });
          }
          wrappedSolLamports += lamports;
        } else if (
          raw.programId === TOKEN_PROGRAM &&
          data.length === 1 &&
          data[0] === 17 &&
          raw.accounts.length === 1 &&
          raw.accounts[0]?.pubkey === vaultWsolAta
        ) {
          sawSyncNative = true;
        } else {
          unsafe(`unexpected setup instruction ${raw.programId} during SOL wrap`, { programId: raw.programId });
        }
      } else {
        unsafe(`unexpected setup instruction ${raw.programId}`, { programId: raw.programId });
      }
    }

    if (role === "cleanup") {
      const isCloseVaultWsol =
        (sellIsNativeSol || buyIsNativeSol) &&
        raw.programId === TOKEN_PROGRAM &&
        data.length === 1 &&
        data[0] === 9 &&
        raw.accounts.length === 3 &&
        raw.accounts[0]?.pubkey === vaultWsolAta &&
        raw.accounts[1]?.pubkey === vault &&
        raw.accounts[2]?.pubkey === vault;
      if (!isCloseVaultWsol) {
        unsafe(`unexpected cleanup instruction ${raw.programId}`, { programId: raw.programId });
      }
      unwrapsSol = true;
    }
  }

  if (sellIsNativeSol) {
    if (wrappedSolLamports !== sellAmountRaw) {
      unsafe(`SOL wrap transfer ${wrappedSolLamports.toString()} disagrees with sellAmount ${sellAmountRaw.toString()}`);
    }
    if (!sawSyncNative) {
      unsafe("SOL wrap transfer missing SPL SyncNative instruction");
    }
  }
  if (buyIsNativeSol && !unwrapsSol) {
    unsafe("native SOL buy missing WSOL unwrap cleanup instruction back to vault");
  }

  const lookupTables: Address[] = [];
  const seenTables = new Set<Address>();
  for (const addr of swapResponse.addressLookupTableAddresses ?? []) {
    if (!isValidAddress(addr)) {
      unsafe(`invalid address lookup table ${String(addr)}`);
    }
    if (!seenTables.has(addr)) {
      seenTables.add(addr);
      lookupTables.push(addr);
    }
  }

  const instructions = keptWithRoles.map((entry) => toContractIx(entry.raw));
  const swapInstruction = toContractIx(keptSwap.raw);

  const uniqueKeys = new Set<Address>();
  for (const ix of instructions) {
    uniqueKeys.add(ix.programId);
    for (const k of ix.keys) uniqueKeys.add(k.pubkey);
  }
  const distinctAccounts = uniqueKeys.size;
  const estimatedInnerBytes = estimateInnerMessageBytes(instructions, lookupTables);

  if (distinctAccounts + lookupTables.length + SQUADS_EXECUTE_FIXED_ACCOUNTS > MAX_SOLANA_TX_ACCOUNTS) {
    throw new SwapRefusalError({
      code: "MESSAGE_TOO_LARGE",
      message: `Swap route requires ${distinctAccounts} distinct inner accounts plus ${lookupTables.length} lookup tables, exceeding the ${MAX_SOLANA_TX_ACCOUNTS}-account execute limit`,
      distinctAccounts,
      estimatedBytes: estimatedInnerBytes,
    });
  }
  if (estimatedInnerBytes > MAX_SQUADS_BUFFER_BYTES) {
    throw new SwapRefusalError({
      code: "MESSAGE_TOO_LARGE",
      message: `Swap inner message (${estimatedInnerBytes} bytes estimated) exceeds the ${MAX_SQUADS_BUFFER_BYTES}-byte Squads buffer limit`,
      distinctAccounts,
      estimatedBytes: estimatedInnerBytes,
    });
  }

  return {
    instructions,
    lookupTables,
    swapInstruction,
    stripped: {
      computeBudgetCount,
      tipCount,
      strippedProgramIds,
      strippedAccounts,
    },
    wrapsSol: sellIsNativeSol && wrappedSolLamports > 0n,
    unwrapsSol,
    distinctAccounts,
    estimatedInnerBytes,
  };
}
