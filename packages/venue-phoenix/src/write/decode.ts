import type { Address, DecodedAction, Ix, PerpsVenue, RiskFlag, SimReason } from '@opensquadron/contracts';
import { TOKEN_PROGRAM_ID } from '@opensquadron/contracts';
import { associatedTokenAddress } from '@opensquadron/solana';
import {
  PHOENIX_EMBER_PROGRAM_ID,
  PHOENIX_EMBER_STATE,
  PHOENIX_ETERNAL_PROGRAM_ID,
  PHOENIX_GLOBAL_CONFIG,
  PHOENIX_LOG_AUTHORITY,
  PHOENIX_PERP_ASSET_MAP,
  PHOENIX_USDC_MINT,
} from '../pins.ts';
import { scaled, ticksToUsd } from '../read/exact.ts';
import { bytesEqual, bytesToHex, decodeBase64Strict, readU128LE, readU64LE } from './bytes.ts';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  EMBER_DISCRIMINANTS,
  ETERNAL_DISCRIMINANTS,
  PHOENIX_ATB_HEADER,
  PHOENIX_CANONICAL_MINT,
  PHOENIX_EMBER_VAULT,
  PHOENIX_GLOBAL_VAULT,
  PHOENIX_GTI_HEADER,
  PHOENIX_ORDER_FLAGS,
  PHOENIX_USDC_ASSET,
  PHOENIX_WITHDRAW_QUEUE,
  SYSTEM_PROGRAM_ID,
  marketPinByAddress,
  phoenixArenaAddress,
  phoenixTraderAddress,
} from './wire.ts';

export interface PhoenixDecodeResult {
  readonly actions: DecodedAction[];
  readonly flags: RiskFlag[];
}

/**
 * Checks minimum required privileges so compiled Squads/Solana messages (which union privileges
 * across instructions and mark payerKey = vault as a writable signer) decode without rejecting
 * promoted flags.
 */
function hasPrivileges(
  keys: readonly Ix['keys'][number][],
  index: number,
  requireSigner: boolean,
  requireWritable: boolean,
  expected?: Address,
): boolean {
  const k = keys[index];
  return !!k
    && (!requireSigner || k.isSigner)
    && (!requireWritable || k.isWritable)
    && (expected === undefined || k.pubkey === expected);
}

/** Fixed program/state/mint/PDA accounts keep exact non-signer and writability flags. */
function isFixedAccount(
  keys: readonly Ix['keys'][number][],
  index: number,
  writable: boolean,
  expected?: Address,
): boolean {
  const k = keys[index];
  return !!k && !k.isSigner && k.isWritable === writable && (expected === undefined || k.pubkey === expected);
}

/** Fixed non-signer account whose writability may be promoted by another instruction in a compiled message. */
function isFixedNonSigner(
  keys: readonly Ix['keys'][number][],
  index: number,
  requireWritable: boolean,
  expected?: Address,
): boolean {
  const k = keys[index];
  return !!k
    && !k.isSigner
    && (!requireWritable || k.isWritable)
    && (expected === undefined || k.pubkey === expected);
}

/** Verifies the contiguous GTI + ATB writable arena slice with no duplicate or substituted accounts. */
function validArenas(keys: readonly Ix['keys'][number][], start: number, end: number): boolean {
  if (end - start < 2) return false;
  if (!isFixedAccount(keys, start, true, PHOENIX_GTI_HEADER)) return false;
  let atbStart = -1;
  for (let i = start + 1; i < end; i++) {
    if (keys[i]!.pubkey === PHOENIX_ATB_HEADER) {
      atbStart = i;
      break;
    }
  }
  if (atbStart < start + 1) return false;
  const seen = new Set<Address>();
  for (let i = start; i < end; i++) {
    const k = keys[i]!;
    if (k.isSigner || !k.isWritable || seen.has(k.pubkey)) return false;
    seen.add(k.pubkey);
  }
  for (let i = start + 1; i < atbStart; i++) {
    if (keys[i]!.pubkey !== phoenixArenaAddress('gti', i - start)) return false;
  }
  for (let i = atbStart + 1; i < end; i++) {
    if (keys[i]!.pubkey !== phoenixArenaAddress('atb', i - atbStart)) return false;
  }
  return true;
}

interface ParsedSplApprove {
  readonly tokenAccount: Address;
  readonly delegate: Address;
  readonly delegateIsSigner: boolean;
  readonly delegateIsWritable: boolean;
  readonly owner: Address;
  readonly amount: bigint;
  readonly mint?: Address;
  readonly decimals?: number;
}

function parseSplApprove(ix: Ix, data: Uint8Array): ParsedSplApprove | null {
  if (ix.programId !== TOKEN_PROGRAM_ID || data.length === 0) return null;
  const tag = data[0];
  if (tag === 4) {
    if (data.length !== 9 || ix.keys.length !== 3) return null;
    if (
      !isFixedAccount(ix.keys, 0, true)
      || !hasPrivileges(ix.keys, 1, false, false)
      || !hasPrivileges(ix.keys, 2, true, false)
    ) {
      return null;
    }
    return {
      tokenAccount: ix.keys[0]!.pubkey,
      delegate: ix.keys[1]!.pubkey,
      delegateIsSigner: ix.keys[1]!.isSigner,
      delegateIsWritable: ix.keys[1]!.isWritable,
      owner: ix.keys[2]!.pubkey,
      amount: readU64LE(data, 1),
    };
  }
  if (tag === 13) {
    if (data.length !== 10 || ix.keys.length !== 4) return null;
    if (
      !isFixedAccount(ix.keys, 0, true)
      || !isFixedNonSigner(ix.keys, 1, false)
      || !hasPrivileges(ix.keys, 2, false, false)
      || !hasPrivileges(ix.keys, 3, true, false)
    ) {
      return null;
    }
    return {
      tokenAccount: ix.keys[0]!.pubkey,
      mint: ix.keys[1]!.pubkey,
      delegate: ix.keys[2]!.pubkey,
      delegateIsSigner: ix.keys[2]!.isSigner,
      delegateIsWritable: ix.keys[2]!.isWritable,
      owner: ix.keys[3]!.pubkey,
      amount: readU64LE(data, 1),
      decimals: data[9]!,
    };
  }
  return null;
}

function isPinnedEmberWithdrawApproval(parsed: ParsedSplApprove): boolean {
  if (parsed.delegate !== PHOENIX_EMBER_STATE || parsed.delegateIsSigner || parsed.delegateIsWritable) return false;
  if (parsed.amount <= 0n) return false;
  if (parsed.mint !== undefined && (parsed.mint !== PHOENIX_CANONICAL_MINT || parsed.decimals !== 6)) return false;
  return parsed.tokenAccount === associatedTokenAddress(parsed.owner, PHOENIX_CANONICAL_MINT);
}

interface ParsedEmberCall {
  readonly direction: 'deposit' | 'withdraw';
  readonly owner: Address;
  readonly amount: bigint;
}

function parseEmberCall(ix: Ix, data: Uint8Array): ParsedEmberCall | null {
  if (ix.programId !== PHOENIX_EMBER_PROGRAM_ID || data.length < 9 || ix.keys.length !== 8) return null;
  const isDeposit = bytesEqual(data.subarray(0, 8), EMBER_DISCRIMINANTS.DEPOSIT);
  const isWithdraw = !isDeposit && bytesEqual(data.subarray(0, 8), EMBER_DISCRIMINANTS.WITHDRAW);
  if (!isDeposit && !isWithdraw) return null;

  let amount: bigint;
  if (isDeposit) {
    if (data.length !== 16) return null;
    amount = readU64LE(data, 8);
  } else {
    // EmberWithdraw carries Option<u64>: only explicit Some(amount > 0) has a verifiable amount.
    if (data.length !== 17 || data[8] !== 1) return null;
    amount = readU64LE(data, 9);
  }
  if (amount <= 0n) return null;

  const owner = ix.keys[0]!.pubkey;
  const usdcAta = associatedTokenAddress(owner, PHOENIX_USDC_MINT);
  const phoenixAta = associatedTokenAddress(owner, PHOENIX_CANONICAL_MINT);
  if (
    !hasPrivileges(ix.keys, 0, true, false)
    || !isFixedAccount(ix.keys, 1, false, PHOENIX_EMBER_STATE)
    || !isFixedAccount(ix.keys, 2, false, PHOENIX_USDC_MINT)
    || !isFixedAccount(ix.keys, 3, true, PHOENIX_CANONICAL_MINT)
    || !isFixedAccount(ix.keys, 4, true, usdcAta)
    || !isFixedAccount(ix.keys, 5, true, phoenixAta)
    || !isFixedAccount(ix.keys, 6, true, PHOENIX_EMBER_VAULT)
    || !isFixedAccount(ix.keys, 7, false, TOKEN_PROGRAM_ID)
  ) {
    return null;
  }
  return { direction: isDeposit ? 'deposit' : 'withdraw', owner, amount };
}

interface ParsedEternalCollateral {
  readonly direction: 'deposit' | 'withdraw';
  readonly trader: Address;
  readonly traderAccount: Address;
  readonly amount: bigint;
}

function parseEternalCollateral(ix: Ix, data: Uint8Array): ParsedEternalCollateral | null {
  if (ix.programId !== PHOENIX_ETERNAL_PROGRAM_ID || data.length !== 16) return null;
  const isDeposit = bytesEqual(data.subarray(0, 8), ETERNAL_DISCRIMINANTS.DEPOSIT_FUNDS);
  const isWithdraw = !isDeposit && bytesEqual(data.subarray(0, 8), ETERNAL_DISCRIMINANTS.WITHDRAW_FUNDS);
  if (!isDeposit && !isWithdraw) return null;

  const amount = readU64LE(data, 8);
  if (amount <= 0n) return null;

  if (
    !isFixedAccount(ix.keys, 0, false, PHOENIX_ETERNAL_PROGRAM_ID)
    || !isFixedAccount(ix.keys, 1, false, PHOENIX_LOG_AUTHORITY)
    || !isFixedAccount(ix.keys, 2, true, PHOENIX_GLOBAL_CONFIG)
    || !hasPrivileges(ix.keys, 3, true, false)
  ) {
    return null;
  }
  const trader = ix.keys[3]!.pubkey;
  const phoenixAta = associatedTokenAddress(trader, PHOENIX_CANONICAL_MINT);

  if (isDeposit) {
    if (ix.keys.length < 10) return null;
    if (
      !isFixedAccount(ix.keys, 4, true, phoenixAta)
      || !isFixedAccount(ix.keys, 5, true)
      || !isFixedAccount(ix.keys, 6, true, PHOENIX_GLOBAL_VAULT)
      || !isFixedAccount(ix.keys, 7, false, TOKEN_PROGRAM_ID)
      || !validArenas(ix.keys, 8, ix.keys.length)
    ) {
      return null;
    }
    return { direction: 'deposit', trader, traderAccount: ix.keys[5]!.pubkey, amount };
  }

  if (ix.keys.length < 12) return null;
  if (
    !isFixedAccount(ix.keys, 4, true)
    || !isFixedAccount(ix.keys, 5, true, PHOENIX_PERP_ASSET_MAP)
    || !isFixedAccount(ix.keys, 6, true, PHOENIX_GLOBAL_VAULT)
    || !isFixedAccount(ix.keys, 7, true, phoenixAta)
    || !isFixedAccount(ix.keys, 8, false, TOKEN_PROGRAM_ID)
    || !validArenas(ix.keys, 9, ix.keys.length - 1)
    || !isFixedAccount(ix.keys, ix.keys.length - 1, true, PHOENIX_WITHDRAW_QUEUE)
  ) {
    return null;
  }
  return { direction: 'withdraw', trader, traderAccount: ix.keys[4]!.pubkey, amount };
}

function parseCreateAta(ix: Ix, data: Uint8Array, allowedMints: readonly Address[]): { owner: Address; mint: Address; action: DecodedAction } | null {
  if (ix.programId !== ASSOCIATED_TOKEN_PROGRAM_ID || ix.keys.length !== 6) return null;
  if (data.length > 1 || (data.length === 1 && data[0] !== 0 && data[0] !== 1)) return null;
  const owner = ix.keys[2]!.pubkey;
  const mint = ix.keys[3]!.pubkey;
  if (!allowedMints.includes(mint)) return null;
  const expectedAta = associatedTokenAddress(owner, mint);
  const mintOk = mint === PHOENIX_CANONICAL_MINT
    ? isFixedNonSigner(ix.keys, 3, false, mint)
    : isFixedAccount(ix.keys, 3, false, mint);
  if (
    !hasPrivileges(ix.keys, 0, true, true)
    || !isFixedAccount(ix.keys, 1, true, expectedAta)
    || !hasPrivileges(ix.keys, 2, false, false)
    || !mintOk
    || !isFixedAccount(ix.keys, 4, false, SYSTEM_PROGRAM_ID)
    || !isFixedAccount(ix.keys, 5, false, TOKEN_PROGRAM_ID)
  ) {
    return null;
  }
  return {
    owner,
    mint,
    action: {
      kind: 'token.account.create',
      detail: `Associated token account for ${mint} owned by ${owner}`,
    },
  };
}

function parsePlaceMarketOrder(ix: Ix, data: Uint8Array): DecodedAction | null {
  if (ix.programId !== PHOENIX_ETERNAL_PROGRAM_ID || ix.keys.length < 10) return null;
  if (data.length < 9 || !bytesEqual(data.subarray(0, 8), ETERNAL_DISCRIMINANTS.PLACE_MARKET_ORDER)) return null;
  if (data[8] !== 2) return null; // OrderPacket::ImmediateOrCancel

  let offset = 9;
  const readU8 = (): number | null => (offset + 1 <= data.length ? data[offset++]! : null);
  const readU64 = (): bigint | null => {
    if (offset + 8 > data.length) return null;
    const v = readU64LE(data, offset);
    offset += 8;
    return v;
  };
  const readOptionU64 = (): { ok: true; value: bigint | null } | { ok: false } => {
    const tag = readU8();
    if (tag === 0) return { ok: true, value: null };
    if (tag === 1) {
      const v = readU64();
      return v === null ? { ok: false } : { ok: true, value: v };
    }
    return { ok: false };
  };

  const side = readU8();
  if (side !== 0 && side !== 1) return null;
  const priceOpt = readOptionU64();
  if (!priceOpt.ok || priceOpt.value === null || priceOpt.value === 0n) return null;
  const numBaseLots = readU64();
  if (numBaseLots === null || numBaseLots === 0n) return null;
  const numQuoteOpt = readOptionU64();
  if (!numQuoteOpt.ok || numQuoteOpt.value !== null) return null;
  const minBaseLots = readU64();
  const minQuoteLots = readU64();
  if (minBaseLots === null || minQuoteLots === null) return null;
  const selfTrade = readU8();
  if (selfTrade === null || selfTrade > 2) return null;
  const matchLimitOpt = readOptionU64();
  if (!matchLimitOpt.ok) return null;
  if (offset + 16 > data.length) return null;
  readU128LE(data, offset);
  offset += 16;
  const lastValidSlotOpt = readOptionU64();
  if (!lastValidSlotOpt.ok) return null;
  const orderFlags = readU8();
  const cancelExisting = readU8();
  if (orderFlags === null || cancelExisting === null || cancelExisting > 1 || offset !== data.length) return null;
  if (orderFlags !== PHOENIX_ORDER_FLAGS.None && orderFlags !== PHOENIX_ORDER_FLAGS.ReduceOnly) return null;

  const orderbook = ix.keys[ix.keys.length - 2]!.pubkey;
  const pin = marketPinByAddress(orderbook);
  if (!pin) return null;
  if (
    !isFixedAccount(ix.keys, 0, false, PHOENIX_ETERNAL_PROGRAM_ID)
    || !isFixedAccount(ix.keys, 1, false, PHOENIX_LOG_AUTHORITY)
    || !isFixedAccount(ix.keys, 2, true, PHOENIX_GLOBAL_CONFIG)
    || !hasPrivileges(ix.keys, 3, true, false)
    || !isFixedAccount(ix.keys, 4, true)
    || !isFixedAccount(ix.keys, 5, true, PHOENIX_PERP_ASSET_MAP)
    || !validArenas(ix.keys, 6, ix.keys.length - 2)
    || !isFixedAccount(ix.keys, ix.keys.length - 2, true, pin.market)
    || !isFixedAccount(ix.keys, ix.keys.length - 1, true, pin.spline)
  ) {
    return null;
  }

  const reduceOnly = orderFlags === PHOENIX_ORDER_FLAGS.ReduceOnly;
  // Reduce-only orders trade opposite to the position side: a Bid closes a short; an Ask closes a long.
  const positionSide = reduceOnly
    ? (side === 0 ? 'short' : 'long')
    : (side === 0 ? 'long' : 'short');

  return {
    kind: reduceOnly ? 'perp.close' : 'perp.open',
    venue: 'phoenix',
    market: pin.symbol,
    side: positionSide,
    sizeBase: scaled(numBaseLots, pin.baseLotDecimals),
    limitPrice: ticksToUsd(priceOpt.value, pin.tickSize, pin.baseLotDecimals),
    settle: 'sync',
    account: ix.keys[4]!.pubkey,
  };
}

function tokenDelegateFlag(parsed: ParsedSplApprove): RiskFlag {
  return {
    code: 'TOKEN_DELEGATE_OR_CLOSE',
    severity: 'danger',
    enforcement: 'advisory',
    evidence: {
      account: parsed.tokenAccount,
      delegate: parsed.delegate,
      amount: parsed.amount.toString(),
    },
  };
}

function unknownResult(ix: Ix, data: Uint8Array | null): PhoenixDecodeResult {
  const phoenixProgram = ix.programId === PHOENIX_ETERNAL_PROGRAM_ID || ix.programId === PHOENIX_EMBER_PROGRAM_ID;
  return {
    actions: [{
      kind: 'unknown',
      programId: ix.programId,
      accounts: ix.keys.map((k) => ({ ...k })),
      dataHex: data ? bytesToHex(data) : '',
    }],
    flags: [{
      code: 'UNKNOWN_PROGRAM',
      severity: 'danger',
      enforcement: 'advisory',
      evidence: {
        programId: ix.programId,
        reason: phoenixProgram ? 'unsupportedOrMalformedInstruction' : 'unregisteredProgram',
      },
    }],
  };
}

/**
 * Single-instruction Phoenix decoder (`PerpsVenue['decode']`). Never throws.
 * An SPL Token approval to the pinned Ember state on the owner's canonical Phoenix-token ATA decodes
 * as `perp.collateral withdraw`; an approval to any other delegate (or any other token account) decodes
 * as `token.authority` (`approve`) so downstream checks raise `TOKEN_DELEGATE_OR_CLOSE`.
 */
export const decode: PerpsVenue['decode'] = (ix) => {
  try {
    const data = decodeBase64Strict(ix.dataB64);
    if (data === null) return null;

    if (ix.programId === ASSOCIATED_TOKEN_PROGRAM_ID) {
      return parseCreateAta(ix, data, [PHOENIX_CANONICAL_MINT])?.action ?? null;
    }

    if (ix.programId === TOKEN_PROGRAM_ID) {
      const approve = parseSplApprove(ix, data);
      if (!approve) return null;
      if (isPinnedEmberWithdrawApproval(approve)) {
        return {
          kind: 'perp.collateral',
          venue: 'phoenix',
          direction: 'withdraw',
          asset: { ...PHOENIX_USDC_ASSET },
          amount: scaled(approve.amount, 6),
          account: phoenixTraderAddress(approve.owner, 0, 0),
        };
      }
      return {
        kind: 'token.authority',
        op: 'approve',
        account: approve.tokenAccount,
        to: approve.delegate,
      };
    }

    if (ix.programId === PHOENIX_EMBER_PROGRAM_ID) {
      const ember = parseEmberCall(ix, data);
      if (!ember) return null;
      return {
        kind: 'perp.collateral',
        venue: 'phoenix',
        direction: ember.direction,
        asset: { ...PHOENIX_USDC_ASSET },
        amount: scaled(ember.amount, 6),
        account: phoenixTraderAddress(ember.owner, 0, 0),
      };
    }

    if (ix.programId === PHOENIX_ETERNAL_PROGRAM_ID) {
      const collateral = parseEternalCollateral(ix, data);
      if (collateral) {
        return {
          kind: 'perp.collateral',
          venue: 'phoenix',
          direction: collateral.direction,
          asset: { ...PHOENIX_USDC_ASSET },
          amount: scaled(collateral.amount, 6),
          account: collateral.traderAccount,
        };
      }
      return parsePlaceMarketOrder(ix, data);
    }

    return null;
  } catch {
    return null;
  }
};

/** Decodes one instruction with its associated risk flags (`TOKEN_DELEGATE_OR_CLOSE` on non-Ember delegates). */
export function decodePhoenixInstruction(ix: Ix): PhoenixDecodeResult {
  const data = decodeBase64Strict(ix.dataB64);
  if (data === null) return unknownResult(ix, null);

  if (ix.programId === TOKEN_PROGRAM_ID) {
    const approve = parseSplApprove(ix, data);
    if (!approve) return unknownResult(ix, data);
    if (isPinnedEmberWithdrawApproval(approve)) {
      return {
        actions: [{
          kind: 'perp.collateral',
          venue: 'phoenix',
          direction: 'withdraw',
          asset: { ...PHOENIX_USDC_ASSET },
          amount: scaled(approve.amount, 6),
          account: phoenixTraderAddress(approve.owner, 0, 0),
        }],
        flags: [],
      };
    }
    return {
      actions: [{
        kind: 'token.authority',
        op: 'approve',
        account: approve.tokenAccount,
        to: approve.delegate,
      }],
      flags: [tokenDelegateFlag(approve)],
    };
  }

  const action = decode(ix);
  return action ? { actions: [action], flags: [] } : unknownResult(ix, data);
}

/**
 * Decodes a full Phoenix instruction sequence.
 * Collapses the Ember deposit pair `[EmberDeposit, DepositFunds]` and the Ember withdrawal triple
 * `[Approve(EMBER_STATE), WithdrawFunds, EmberWithdraw]` (with optional idempotent ATA creations).
 * An approval is absorbed into `perp.collateral withdraw` ONLY when:
 *   1. its delegate equals the pinned `PHOENIX_EMBER_STATE`,
 *   2. its token account is the owner's canonical Phoenix-token ATA,
 *   3. it is followed by matching `WithdrawFunds` and `EmberWithdraw` for the same owner, and
 *   4. the approved amount equals `EmberWithdraw`'s amount (leaving zero dangling delegation).
 * Any other delegate, account, standalone approval or excess approval raises `TOKEN_DELEGATE_OR_CLOSE`.
 */
export function decodePhoenixInstructions(instructions: readonly Ix[]): PhoenixDecodeResult {
  const actions: DecodedAction[] = [];
  const flags: RiskFlag[] = [];
  let i = 0;

  while (i < instructions.length) {
    const ix = instructions[i]!;
    const data = decodeBase64Strict(ix.dataB64);

    // Try matching Phoenix withdrawal sequence: Approve(EMBER_STATE) -> [CreateUsdcAta] -> WithdrawFunds -> EmberWithdraw.
    if (data && ix.programId === TOKEN_PROGRAM_ID) {
      const approve = parseSplApprove(ix, data);
      if (approve) {
        if (isPinnedEmberWithdrawApproval(approve)) {
          let cursor = i + 1;
          let optionalUsdcAta: DecodedAction | null = null;
          if (cursor < instructions.length) {
            const maybeAtaData = decodeBase64Strict(instructions[cursor]!.dataB64);
            const maybeAta = maybeAtaData ? parseCreateAta(instructions[cursor]!, maybeAtaData, [PHOENIX_USDC_MINT]) : null;
            if (maybeAta && maybeAta.owner === approve.owner) {
              optionalUsdcAta = maybeAta.action;
              cursor += 1;
            }
          }
          if (cursor + 1 < instructions.length) {
            const wfIx = instructions[cursor]!;
            const ewIx = instructions[cursor + 1]!;
            const wfData = decodeBase64Strict(wfIx.dataB64);
            const ewData = decodeBase64Strict(ewIx.dataB64);
            const wf = wfData ? parseEternalCollateral(wfIx, wfData) : null;
            const ew = ewData ? parseEmberCall(ewIx, ewData) : null;
            if (
              wf && wf.direction === 'withdraw' && wf.trader === approve.owner
              && ew && ew.direction === 'withdraw' && ew.owner === approve.owner
              && approve.amount === ew.amount
              && wf.amount <= approve.amount
            ) {
              if (optionalUsdcAta) actions.push(optionalUsdcAta);
              actions.push({
                kind: 'perp.collateral',
                venue: 'phoenix',
                direction: 'withdraw',
                asset: { ...PHOENIX_USDC_ASSET },
                amount: scaled(ew.amount, 6),
                account: wf.traderAccount,
              });
              i = cursor + 2;
              continue;
            }
          }
        }
        // Any non-Ember delegate, wrong account, excess approval, or standalone approval raises TOKEN_DELEGATE_OR_CLOSE.
        actions.push({
          kind: 'token.authority',
          op: 'approve',
          account: approve.tokenAccount,
          to: approve.delegate,
        });
        flags.push(tokenDelegateFlag(approve));
        i += 1;
        continue;
      }
    }

    // Try matching Phoenix deposit pair: EmberDeposit + DepositFunds for the same owner and amount.
    if (data && ix.programId === PHOENIX_EMBER_PROGRAM_ID && i + 1 < instructions.length) {
      const ed = parseEmberCall(ix, data);
      if (ed && ed.direction === 'deposit') {
        const dfIx = instructions[i + 1]!;
        const dfData = decodeBase64Strict(dfIx.dataB64);
        const df = dfData ? parseEternalCollateral(dfIx, dfData) : null;
        if (df && df.direction === 'deposit' && df.trader === ed.owner && df.amount === ed.amount) {
          actions.push({
            kind: 'perp.collateral',
            venue: 'phoenix',
            direction: 'deposit',
            asset: { ...PHOENIX_USDC_ASSET },
            amount: scaled(df.amount, 6),
            account: df.traderAccount,
          });
          i += 2;
          continue;
        }
      }
    }

    const single = decodePhoenixInstruction(ix);
    actions.push(...single.actions);
    flags.push(...single.flags);
    i += 1;
  }

  return { actions, flags };
}

/** Maps Phoenix Eternal and Ember custom program error codes to typed `SimReason` values. */
export const explainError: PerpsVenue['explainError'] = (code): SimReason | null => {
  if (!Number.isInteger(code) || code < 0) return null;
  if ([12289, 12293, 12294, 12305].includes(code)) return 'staleOracle';
  if ([24578, 24582, 24589, 24590].includes(code)) return 'priceBandPassed';
  if ([6028, 8201, 20481, 20484, 36865].includes(code)) return 'insufficientFunds';
  if ([8193, 8449, 16385, 24580, 24581, 24588, 37123, 37126, 37136].includes(code)) return 'venueRefusesFill';
  if (
    (code >= 257 && code <= 271)
    || (code >= 6000 && code <= 6035)
    || [16386, 16387, 16388, 24584].includes(code)
  ) {
    return 'programError';
  }
  return null;
};
