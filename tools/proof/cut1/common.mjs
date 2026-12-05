/**
 * Shared constants, strict parsers, schema & consistency validators, hashing,
 * and dual-endpoint read-only RPC transport for Cut 1 proof collection and verification.
 *
 * All money values remain exact decimal strings or raw integer strings (`bigint`).
 * Zero JavaScript floating-point numbers are used for balances, fees, or tolerances.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AddressSchema, ExactSchema, SigSchema, U64Schema, VenueIdSchema } from '@opensquadron/contracts';
import { compare } from '@opensquadron/risk';
import { associatedTokenAddress, checkEndpointPair, TOKEN_PROGRAM } from '@opensquadron/solana';
import { SQUADS_PROGRAM_ID, vaultPda } from '@opensquadron/txcheck';
import { JUPITER_PROGRAM_ID } from '@opensquadron/venue-jupiter';
import { PERCOLATOR_PROGRAM_ID } from '@opensquadron/venue-percolator';
import { PHOENIX_ETERNAL_PROGRAM_ID } from '@opensquadron/venue-phoenix';

export const PROOF_FORMAT = 'opensquadron-cut1-proof-v1';
export const TOOL_VERSION = '1.0.0';
export const LEDGER_BASIS = 'docs/video/demo-ledger.md';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** Public keyless mainnet RPC endpoints already pinned across the repository. */
export const DEFAULT_PUBLIC_ENDPOINTS = Object.freeze([
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com',
]);

/** Rehearsal squadron constants from proof/rig.json. */
export const REHEARSAL_SQUADRON = Object.freeze({
  multisig: '87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt',
  vault: 'H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE',
  vaultIndex: 0,
  vaultUsdcAta: associatedTokenAddress('H8vtGf29iP8LyHcqThvDnyhkLFx1H4T5uNGVNpsQQThE', USDC_MINT, TOKEN_PROGRAM),
  voter1: 'Bde9T1VuhUYqrXzqrtJem9fmmvAdDTehqpbGfTsqjSn1',
  voter2: 'EX9jrzshwwsiYfK3pEt8Zs6yhvH2qRoUwS5uEhfVz4xH',
  agent: 'GiybMdc1ctf1tzJKR54HBb5MWcpwsPCmYcCfgFwDP7Wa',
  threshold: 2,
  timeLockSec: 60,
});

export const VENUE_PROGRAMS = Object.freeze({
  jupiter: JUPITER_PROGRAM_ID,
  phoenix: PHOENIX_ETERNAL_PROGRAM_ID,
  percolator: PERCOLATOR_PROGRAM_ID,
});

export const VENUE_SETTLE_MODE = Object.freeze({
  jupiter: 'keeper',
  phoenix: 'sync',
  percolator: 'sync',
});

export const VENUE_DEFAULT_MARKET = Object.freeze({
  jupiter: 'SOL',
  phoenix: 'SOL',
  percolator: 'BTC',
});

/**
 * Default Cut 1 rehearsal ledger round-trip tolerances (open + close, returning to flat).
 * - SOL: covers one-time Jupiter Position PDA rent (~0.0024 SOL if newly created) plus
 *   optional Phoenix trader account / Percolator rent variance, capped at 0.015 SOL.
 * - USDC: covers Jupiter 6 bps open + 6 bps close (~0.039 USDC at $32.50) + borrow/impact
 *   + price drift during the 60 s time lock, capped at 1.00 USDC (matching WEB-14 DEFAULT_CAPS).
 */
export const DEFAULT_LEDGER_TOLERANCE = Object.freeze({
  maxSolLossLamports: '15000000',
  maxUsdcLossRaw: '1000000',
});

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const SHA256_RE = /^[0-9a-f]{64}$/;
const I64_RE = /^-?(?:0|[1-9][0-9]{0,19})$/;
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const MARKETS = new Set(['SOL', 'BTC', 'ETH']);
const SIDES = new Set(['short', 'long']);
const ROLES = new Set([
  'open.create',
  'open.approve',
  'open.execute',
  'open.keeperFill',
  'close.create',
  'close.approve',
  'close.execute',
  'close.keeperFill',
  'auxiliary.create',
  'auxiliary.approve',
  'auxiliary.execute',
]);
const READ_ONLY_METHODS = new Set([
  'getSignatureStatuses',
  'getTransaction',
  'getAccountInfo',
  'getMultipleAccounts',
]);

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Strict base58 decoder; returns null on invalid characters. */
export function decodeBase58(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  let value = 0n;
  for (const ch of text) {
    const digit = BASE58_ALPHABET.indexOf(ch);
    if (digit < 0) return null;
    value = value * 58n + BigInt(digit);
  }
  const bytes = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  for (const ch of text) {
    if (ch !== '1') break;
    bytes.push(0);
  }
  bytes.reverse();
  return Uint8Array.from(bytes);
}

export function isValidAddress(value) {
  if (typeof value !== 'string' || !AddressSchema.safeParse(value).success) return false;
  const decoded = decodeBase58(value);
  return decoded !== null && decoded.length === 32;
}

export function isValidSignature(value) {
  if (typeof value !== 'string' || !SigSchema.safeParse(value).success) return false;
  const decoded = decodeBase58(value);
  return decoded !== null && decoded.length === 64;
}

export function isValidU64(value) {
  return typeof value === 'string' && U64Schema.safeParse(value).success;
}

export function isValidI64(value) {
  if (typeof value !== 'string' || !I64_RE.test(value)) return false;
  const n = BigInt(value);
  return n >= -(1n << 63n) && n <= (1n << 63n) - 1n;
}

export function isValidIsoTimestamp(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && value.includes('T');
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Deterministic key-sorted JSON serialization for reproducible content hashing. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function computeContentSha256(doc) {
  const clone = { ...doc };
  delete clone.contentSha256;
  return sha256Hex(canonicalJson(clone));
}

/**
 * Parses JSON strictly, rejecting duplicate object keys at every nesting level.
 * Standard `JSON.parse` silently keeps only the last value of a duplicate key,
 * which would hide a duplicated step in a journal or proof file.
 */
export function parseJsonStrict(text, label = 'JSON') {
  if (typeof text !== 'string') throw new Error(`${label}: expected string input`);
  let i = 0;
  const len = text.length;

  function skipWs() {
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  }

  function parseString() {
    if (text[i] !== '"') throw new Error(`${label}: expected string at offset ${i}`);
    const start = i;
    i++;
    while (i < len) {
      const ch = text[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i++;
        return JSON.parse(text.slice(start, i));
      }
      i++;
    }
    throw new Error(`${label}: unterminated string at offset ${start}`);
  }

  function parseValue(path) {
    skipWs();
    if (i >= len) throw new Error(`${label}: unexpected end of JSON at ${path || '/'}`);
    const ch = text[i];
    if (ch === '{') return parseObject(path);
    if (ch === '[') return parseArray(path);
    if (ch === '"') return parseString();
    if (ch === 't' && text.startsWith('true', i)) { i += 4; return true; }
    if (ch === 'f' && text.startsWith('false', i)) { i += 5; return false; }
    if (ch === 'n' && text.startsWith('null', i)) { i += 4; return null; }
    const numMatch = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (numMatch) {
      i += numMatch[0].length;
      return Number(numMatch[0]);
    }
    throw new Error(`${label}: unexpected token at offset ${i}`);
  }

  function parseObject(path) {
    i++; // '{'
    skipWs();
    const obj = {};
    const seen = new Set();
    if (text[i] === '}') {
      i++;
      return obj;
    }
    while (i < len) {
      skipWs();
      const key = parseString();
      if (seen.has(key)) {
        const err = new Error(`${label}: duplicate key "${key}" at ${path || '/'}`);
        err.code = 'DUPLICATE_KEY';
        throw err;
      }
      seen.add(key);
      skipWs();
      if (text[i] !== ':') throw new Error(`${label}: expected ':' after key "${key}"`);
      i++;
      obj[key] = parseValue(`${path}/${key}`);
      skipWs();
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] === '}') {
        i++;
        return obj;
      }
      throw new Error(`${label}: expected ',' or '}' at offset ${i}`);
    }
    throw new Error(`${label}: unterminated object at ${path || '/'}`);
  }

  function parseArray(path) {
    i++; // '['
    skipWs();
    const arr = [];
    if (text[i] === ']') {
      i++;
      return arr;
    }
    let idx = 0;
    while (i < len) {
      arr.push(parseValue(`${path}/${idx++}`));
      skipWs();
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] === ']') {
        i++;
        return arr;
      }
      throw new Error(`${label}: expected ',' or ']' at offset ${i}`);
    }
    throw new Error(`${label}: unterminated array at ${path || '/'}`);
  }

  const parsed = parseValue('');
  skipWs();
  if (i !== len) throw new Error(`${label}: trailing content at offset ${i}`);
  return parsed;
}

/** Enumerates every SignatureRecord in a Cut 1 proof document in canonical loop order. */
export function listVenueSignatureRecords(venueEntry) {
  const out = [];
  const push = (rec, phase, auxIndex = null) => {
    if (!rec) return;
    out.push({ record: rec, venue: venueEntry, phase, auxIndex });
  };
  push(venueEntry.create, 'open');
  for (const app of venueEntry.approvals ?? []) push(app, 'open');
  push(venueEntry.execute, 'open');
  if (venueEntry.keeperFill) push(venueEntry.keeperFill, 'open');
  if (venueEntry.close) {
    push(venueEntry.close.create, 'close');
    for (const app of venueEntry.close.approvals ?? []) push(app, 'close');
    push(venueEntry.close.execute, 'close');
    if (venueEntry.close.keeperFill) push(venueEntry.close.keeperFill, 'close');
  }
  for (let i = 0; i < (venueEntry.auxiliary?.length ?? 0); i++) {
    const aux = venueEntry.auxiliary[i];
    push(aux.create, `aux:${aux.kind}`, i);
    for (const app of aux.approvals ?? []) push(app, `aux:${aux.kind}`, i);
    push(aux.execute, `aux:${aux.kind}`, i);
  }
  return out;
}

export function listAllSignatureRecords(doc) {
  const out = [];
  for (const venue of doc.venues ?? []) {
    out.push(...listVenueSignatureRecords(venue));
  }
  return out;
}

function validateSignatureRecord(rec, expectedRole, path, errors) {
  if (!isPlainObject(rec)) {
    errors.push({ code: 'SCHEMA_INVALID', path, message: 'expected signature record object' });
    return;
  }
  const allowedKeys = new Set(['signature', 'slot', 'role', 'signer', 'programId', 'expectedError', 'proposalIndex', 'label', 'bundledApprove']);
  for (const key of Object.keys(rec)) {
    if (!allowedKeys.has(key)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.${key}`, message: `unexpected property "${key}"` });
  }
  if (!isValidSignature(rec.signature)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.signature`, message: 'invalid 64-byte base58 signature' });
  if (!Number.isSafeInteger(rec.slot) || rec.slot < 0) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.slot`, message: 'slot must be a non-negative safe integer' });
  if (typeof rec.role !== 'string' || !ROLES.has(rec.role)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.role`, message: `invalid role "${String(rec.role)}"` });
  else if (expectedRole && rec.role !== expectedRole) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.role`, message: `expected role "${expectedRole}", got "${rec.role}"` });
  if (!isValidAddress(rec.signer)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.signer`, message: 'invalid 32-byte base58 signer address' });
  if (!isValidAddress(rec.programId)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.programId`, message: 'invalid 32-byte base58 programId' });
  if (!Object.hasOwn(rec, 'expectedError') || rec.expectedError !== null) {
    errors.push({ code: 'SCHEMA_INVALID', path: `${path}.expectedError`, message: 'expectedError must be explicitly null' });
  }
  if (rec.proposalIndex !== undefined && !isValidU64(rec.proposalIndex)) {
    errors.push({ code: 'SCHEMA_INVALID', path: `${path}.proposalIndex`, message: 'proposalIndex must be a u64 string' });
  }
  if (rec.label !== undefined && (typeof rec.label !== 'string' || rec.label.trim().length === 0)) {
    errors.push({ code: 'SCHEMA_INVALID', path: `${path}.label`, message: 'label must be a non-empty string' });
  }
  if (rec.bundledApprove !== undefined && typeof rec.bundledApprove !== 'boolean') {
    errors.push({ code: 'SCHEMA_INVALID', path: `${path}.bundledApprove`, message: 'bundledApprove must be a boolean' });
  }
}

function validateBalanceSnapshot(snap, path, errors) {
  if (!isPlainObject(snap)) {
    errors.push({ code: 'SCHEMA_INVALID', path, message: 'expected balance snapshot object' });
    return;
  }
  const allowed = new Set(['vaultLamports', 'vaultUsdcRaw', 'member1Lamports', 'member2Lamports', 'rentPayerAddress', 'rentPayerLamports', 'slots', 'observedAt']);
  for (const key of Object.keys(snap)) {
    if (!allowed.has(key)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.${key}`, message: `unexpected property "${key}"` });
  }
  if (!isValidU64(snap.vaultLamports)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.vaultLamports`, message: 'must be u64 integer string' });
  if (!isValidU64(snap.vaultUsdcRaw)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.vaultUsdcRaw`, message: 'must be u64 integer string' });
  if (snap.member1Lamports !== undefined && !isValidU64(snap.member1Lamports)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.member1Lamports`, message: 'must be u64 integer string' });
  if (snap.member2Lamports !== undefined && !isValidU64(snap.member2Lamports)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.member2Lamports`, message: 'must be u64 integer string' });
  if (snap.rentPayerAddress !== undefined && !isValidAddress(snap.rentPayerAddress)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.rentPayerAddress`, message: 'invalid address' });
  if (snap.rentPayerLamports !== undefined && !isValidU64(snap.rentPayerLamports)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.rentPayerLamports`, message: 'must be u64 integer string' });
  if (!Array.isArray(snap.slots) || !snap.slots.every(s => Number.isSafeInteger(s) && s >= 0)) {
    errors.push({ code: 'SCHEMA_INVALID', path: `${path}.slots`, message: 'slots must be an array of non-negative integers' });
  }
  if (!isValidIsoTimestamp(snap.observedAt)) errors.push({ code: 'SCHEMA_INVALID', path: `${path}.observedAt`, message: 'observedAt must be ISO-8601 timestamp' });
}

/** Validates schema conformance against tools/proof/cut1/signatures.schema.json. */
export function validateProofSchema(doc) {
  const errors = [];
  if (!isPlainObject(doc)) {
    return [{ code: 'SCHEMA_INVALID', path: '', message: 'proof document must be a JSON object' }];
  }
  const topAllowed = new Set(['format', 'toolVersion', 'collectedAt', 'squadron', 'journals', 'ledger', 'venues', 'contentSha256']);
  for (const key of Object.keys(doc)) {
    if (!topAllowed.has(key)) errors.push({ code: 'SCHEMA_INVALID', path: key, message: `unexpected top-level property "${key}"` });
  }
  if (doc.format !== PROOF_FORMAT) errors.push({ code: 'SCHEMA_INVALID', path: 'format', message: `expected "${PROOF_FORMAT}"` });
  if (typeof doc.toolVersion !== 'string' || !SEMVER_RE.test(doc.toolVersion)) errors.push({ code: 'SCHEMA_INVALID', path: 'toolVersion', message: 'expected semver string' });
  if (!isValidIsoTimestamp(doc.collectedAt)) errors.push({ code: 'SCHEMA_INVALID', path: 'collectedAt', message: 'expected ISO-8601 date-time' });
  if (typeof doc.contentSha256 !== 'string' || !SHA256_RE.test(doc.contentSha256)) {
    errors.push({ code: 'SCHEMA_INVALID', path: 'contentSha256', message: 'expected 64-char hex sha256' });
  }

  // Squadron
  if (!isPlainObject(doc.squadron)) {
    errors.push({ code: 'SCHEMA_INVALID', path: 'squadron', message: 'expected squadron object' });
  } else {
    const sq = doc.squadron;
    if (!isValidAddress(sq.multisig)) errors.push({ code: 'SCHEMA_INVALID', path: 'squadron.multisig', message: 'invalid multisig address' });
    if (!isValidAddress(sq.vault)) errors.push({ code: 'SCHEMA_INVALID', path: 'squadron.vault', message: 'invalid vault address' });
    if (!Number.isInteger(sq.vaultIndex) || sq.vaultIndex < 0 || sq.vaultIndex > 255) errors.push({ code: 'SCHEMA_INVALID', path: 'squadron.vaultIndex', message: 'vaultIndex must be 0..255' });
    if (!isValidAddress(sq.vaultUsdcAta)) errors.push({ code: 'SCHEMA_INVALID', path: 'squadron.vaultUsdcAta', message: 'invalid vaultUsdcAta address' });
    if (!Number.isInteger(sq.threshold) || sq.threshold < 1) errors.push({ code: 'SCHEMA_INVALID', path: 'squadron.threshold', message: 'threshold must be >= 1' });
    if (!Number.isInteger(sq.timeLockSec) || sq.timeLockSec < 0) errors.push({ code: 'SCHEMA_INVALID', path: 'squadron.timeLockSec', message: 'timeLockSec must be >= 0' });
  }

  // Journals
  if (!Array.isArray(doc.journals) || doc.journals.length === 0) {
    errors.push({ code: 'SCHEMA_INVALID', path: 'journals', message: 'journals must be a non-empty array' });
  } else {
    doc.journals.forEach((j, idx) => {
      const p = `journals[${idx}]`;
      if (!isPlainObject(j)) { errors.push({ code: 'SCHEMA_INVALID', path: p, message: 'expected journal object' }); return; }
      if (typeof j.path !== 'string' || j.path.length === 0) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.path`, message: 'path required' });
      if (typeof j.sha256 !== 'string' || !SHA256_RE.test(j.sha256)) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.sha256`, message: 'expected 64-char hex sha256' });
      if (typeof j.format !== 'string' || j.format.length === 0) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.format`, message: 'format required' });
      if (!Number.isInteger(j.runIndex) || j.runIndex < 1) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.runIndex`, message: 'runIndex must be >= 1' });
      if (!VenueIdSchema.safeParse(j.venue).success) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.venue`, message: 'invalid venue id' });
    });
  }

  // Ledger
  if (!isPlainObject(doc.ledger)) {
    errors.push({ code: 'SCHEMA_INVALID', path: 'ledger', message: 'expected ledger object' });
  } else {
    const l = doc.ledger;
    if (typeof l.basis !== 'string' || l.basis.length === 0) errors.push({ code: 'SCHEMA_INVALID', path: 'ledger.basis', message: 'basis required' });
    if (!isPlainObject(l.tolerance)) {
      errors.push({ code: 'SCHEMA_INVALID', path: 'ledger.tolerance', message: 'tolerance object required' });
    } else {
      if (!isValidU64(l.tolerance.maxSolLossLamports)) errors.push({ code: 'SCHEMA_INVALID', path: 'ledger.tolerance.maxSolLossLamports', message: 'u64 string required' });
      if (!isValidU64(l.tolerance.maxUsdcLossRaw)) errors.push({ code: 'SCHEMA_INVALID', path: 'ledger.tolerance.maxUsdcLossRaw', message: 'u64 string required' });
      if (l.tolerance.expectedVaultSolDeltaLamports !== undefined && !isValidI64(l.tolerance.expectedVaultSolDeltaLamports)) {
        errors.push({ code: 'SCHEMA_INVALID', path: 'ledger.tolerance.expectedVaultSolDeltaLamports', message: 'i64 string required' });
      }
      if (l.tolerance.expectedVaultUsdcDeltaRaw !== undefined && !isValidI64(l.tolerance.expectedVaultUsdcDeltaRaw)) {
        errors.push({ code: 'SCHEMA_INVALID', path: 'ledger.tolerance.expectedVaultUsdcDeltaRaw', message: 'i64 string required' });
      }
    }
    validateBalanceSnapshot(l.before, 'ledger.before', errors);
    validateBalanceSnapshot(l.after, 'ledger.after', errors);
    if (!isPlainObject(l.delta)) {
      errors.push({ code: 'SCHEMA_INVALID', path: 'ledger.delta', message: 'delta object required' });
    } else {
      if (!isValidI64(l.delta.vaultLamports)) errors.push({ code: 'SCHEMA_INVALID', path: 'ledger.delta.vaultLamports', message: 'i64 string required' });
      if (!isValidI64(l.delta.vaultUsdcRaw)) errors.push({ code: 'SCHEMA_INVALID', path: 'ledger.delta.vaultUsdcRaw', message: 'i64 string required' });
    }
  }

  // Venues
  if (!Array.isArray(doc.venues) || doc.venues.length === 0) {
    errors.push({ code: 'SCHEMA_INVALID', path: 'venues', message: 'venues must be a non-empty array' });
  } else {
    doc.venues.forEach((v, idx) => {
      const p = `venues[${idx}]`;
      if (!isPlainObject(v)) { errors.push({ code: 'SCHEMA_INVALID', path: p, message: 'expected venue proof object' }); return; }
      if (!VenueIdSchema.safeParse(v.venue).success) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.venue`, message: 'invalid venue id' });
      if (v.settle !== 'keeper' && v.settle !== 'sync') errors.push({ code: 'SCHEMA_INVALID', path: `${p}.settle`, message: 'settle must be keeper or sync' });
      if (!isValidAddress(v.programId)) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.programId`, message: 'invalid programId' });
      if (!MARKETS.has(v.market)) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.market`, message: 'market must be SOL, BTC, or ETH' });
      if (!SIDES.has(v.side)) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.side`, message: 'side must be short or long' });
      if (!isValidAddress(v.positionAccount)) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.positionAccount`, message: 'invalid positionAccount' });
      if (!isValidU64(v.openProposalIndex)) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.openProposalIndex`, message: 'u64 string required' });
      if (!isValidU64(v.closeProposalIndex)) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.closeProposalIndex`, message: 'u64 string required' });
      for (const field of ['expectedOpenSizeUsd', 'expectedOpenSizeBase', 'expectedCollateralUsdc']) {
        if (v[field] !== undefined && (typeof v[field] !== 'string' || !ExactSchema.safeParse(v[field]).success || compare(v[field], '0') <= 0)) {
          errors.push({ code: 'SCHEMA_INVALID', path: `${p}.${field}`, message: 'must be a positive exact decimal string' });
        }
      }
      validateSignatureRecord(v.create, 'open.create', `${p}.create`, errors);
      if (!Array.isArray(v.approvals) || v.approvals.length === 0) {
        errors.push({ code: 'SCHEMA_INVALID', path: `${p}.approvals`, message: 'approvals must be a non-empty array' });
      } else {
        v.approvals.forEach((a, i) => validateSignatureRecord(a, 'open.approve', `${p}.approvals[${i}]`, errors));
      }
      validateSignatureRecord(v.execute, 'open.execute', `${p}.execute`, errors);
      if (v.settle === 'keeper') {
        validateSignatureRecord(v.keeperFill, 'open.keeperFill', `${p}.keeperFill`, errors);
      } else if (v.keeperFill !== null) {
        errors.push({ code: 'SCHEMA_INVALID', path: `${p}.keeperFill`, message: 'sync venues must set keeperFill to null' });
      }

      if (!isPlainObject(v.close)) {
        errors.push({ code: 'SCHEMA_INVALID', path: `${p}.close`, message: 'close object required' });
      } else {
        validateSignatureRecord(v.close.create, 'close.create', `${p}.close.create`, errors);
        if (!Array.isArray(v.close.approvals) || v.close.approvals.length === 0) {
          errors.push({ code: 'SCHEMA_INVALID', path: `${p}.close.approvals`, message: 'close.approvals must be a non-empty array' });
        } else {
          v.close.approvals.forEach((a, i) => validateSignatureRecord(a, 'close.approve', `${p}.close.approvals[${i}]`, errors));
        }
        validateSignatureRecord(v.close.execute, 'close.execute', `${p}.close.execute`, errors);
        if (v.settle === 'keeper') {
          validateSignatureRecord(v.close.keeperFill, 'close.keeperFill', `${p}.close.keeperFill`, errors);
        } else if (v.close.keeperFill !== null) {
          errors.push({ code: 'SCHEMA_INVALID', path: `${p}.close.keeperFill`, message: 'sync venues must set close.keeperFill to null' });
        }
      }

      if (v.auxiliary !== undefined) {
        if (!Array.isArray(v.auxiliary)) {
          errors.push({ code: 'SCHEMA_INVALID', path: `${p}.auxiliary`, message: 'auxiliary must be an array' });
        } else {
          v.auxiliary.forEach((aux, i) => {
            const ap = `${p}.auxiliary[${i}]`;
            if (!isPlainObject(aux)) { errors.push({ code: 'SCHEMA_INVALID', path: ap, message: 'expected auxiliary object' }); return; }
            if (!['deposit', 'withdraw', 'exit'].includes(aux.kind)) errors.push({ code: 'SCHEMA_INVALID', path: `${ap}.kind`, message: 'invalid auxiliary kind' });
            if (!isValidU64(aux.proposalIndex)) errors.push({ code: 'SCHEMA_INVALID', path: `${ap}.proposalIndex`, message: 'u64 string required' });
            validateSignatureRecord(aux.create, 'auxiliary.create', `${ap}.create`, errors);
            if (!Array.isArray(aux.approvals)) errors.push({ code: 'SCHEMA_INVALID', path: `${ap}.approvals`, message: 'approvals array required' });
            else aux.approvals.forEach((a, j) => validateSignatureRecord(a, 'auxiliary.approve', `${ap}.approvals[${j}]`, errors));
            validateSignatureRecord(aux.execute, 'auxiliary.execute', `${ap}.execute`, errors);
          });
        }
      }
      if (v.ledger !== undefined) {
        if (!isPlainObject(v.ledger)) errors.push({ code: 'SCHEMA_INVALID', path: `${p}.ledger`, message: 'expected venue ledger object' });
        else {
          validateBalanceSnapshot(v.ledger.before, `${p}.ledger.before`, errors);
          validateBalanceSnapshot(v.ledger.after, `${p}.ledger.after`, errors);
        }
      }
    });
  }

  return errors;
}

/**
 * Validates internal consistency, PDA derivations, signature uniqueness, approver distinctness,
 * threshold count, slot ordering, ledger delta arithmetic & fee tolerance, and content hash.
 */
export function validateOfflineConsistency(doc, { rawBytes = null, expectedFileSha256 = null } = {}) {
  const checks = [];
  const push = (name, ok, code, detail) => checks.push({ name, status: ok ? 'PASS' : 'FAIL', ...(ok ? {} : { code }), detail });

  // 1. Self-contained content SHA-256
  const computedContent = computeContentSha256(doc);
  push(
    'content-sha256',
    computedContent === doc.contentSha256,
    'HASH_MISMATCH',
    computedContent === doc.contentSha256
      ? `contentSha256=${computedContent.slice(0, 16)}...`
      : `contentSha256 mismatch: recorded ${doc.contentSha256}, computed ${computedContent}`,
  );

  // 2. Recorded external file SHA-256 (if provided)
  if (expectedFileSha256 !== null && rawBytes !== null) {
    const actualFileHash = sha256Hex(rawBytes);
    push(
      'recorded-file-sha256',
      actualFileHash === expectedFileSha256,
      'RECORDED_HASH_MISMATCH',
      actualFileHash === expectedFileSha256
        ? `file sha256=${actualFileHash.slice(0, 16)}...`
        : `file sha256 mismatch: recorded ${expectedFileSha256}, actual ${actualFileHash}`,
    );
  }

  // 3. Squadron PDA derivations
  const derivedVault = vaultPda(doc.squadron.multisig, doc.squadron.vaultIndex);
  const derivedAta = associatedTokenAddress(derivedVault, USDC_MINT, TOKEN_PROGRAM);
  const pdaOk = derivedVault === doc.squadron.vault && derivedAta === doc.squadron.vaultUsdcAta;
  push(
    'squadron-pdas',
    pdaOk,
    'PDA_MISMATCH',
    pdaOk
      ? `vault=${derivedVault} usdcAta=${derivedAta}`
      : `derived vault=${derivedVault} (got ${doc.squadron.vault}), ata=${derivedAta} (got ${doc.squadron.vaultUsdcAta})`,
  );

  // 4. Unique venues & venue-to-program/settle alignment
  const seenVenues = new Set();
  const venueErrors = [];
  for (const v of doc.venues) {
    if (seenVenues.has(v.venue)) venueErrors.push(`duplicate venue ${v.venue}`);
    seenVenues.add(v.venue);
    if (v.programId !== VENUE_PROGRAMS[v.venue]) {
      venueErrors.push(`${v.venue} programId ${v.programId} != pinned ${VENUE_PROGRAMS[v.venue]}`);
    }
    if (v.settle !== VENUE_SETTLE_MODE[v.venue]) {
      venueErrors.push(`${v.venue} settle ${v.settle} != expected ${VENUE_SETTLE_MODE[v.venue]}`);
    }
    if (BigInt(v.closeProposalIndex) <= BigInt(v.openProposalIndex)) {
      venueErrors.push(`${v.venue} closeProposalIndex ${v.closeProposalIndex} must exceed openProposalIndex ${v.openProposalIndex}`);
    }
  }
  push('venue-configuration', venueErrors.length === 0, 'VENUE_CONFIG_INVALID', venueErrors.length === 0 ? `${doc.venues.length} venue(s)` : venueErrors.join('; '));

  // 5. Global signature uniqueness across roles & programId consistency
  const sigRoles = new Map();
  const sigDupes = [];
  const roleProgramErrors = [];
  for (const v of doc.venues) {
    for (const item of listVenueSignatureRecords(v)) {
      const { record } = item;
      const roleTag = `${v.venue}:${record.role}`;
      if (sigRoles.has(record.signature)) {
        sigDupes.push(`${record.signature.slice(0, 12)}... reused in ${sigRoles.get(record.signature)} and ${roleTag}`);
      } else {
        sigRoles.set(record.signature, roleTag);
      }
      const expectedProg = record.role.endsWith('.keeperFill') ? v.programId : SQUADS_PROGRAM_ID;
      if (record.programId !== expectedProg) {
        roleProgramErrors.push(`${roleTag} programId ${record.programId} != expected ${expectedProg}`);
      }
    }
  }
  push('unique-signatures', sigDupes.length === 0, 'DUPLICATE_SIGNATURE_ROLE', sigDupes.length === 0 ? `${sigRoles.size} distinct signatures` : sigDupes.join('; '));
  push('role-programs', roleProgramErrors.length === 0, 'PROGRAM_ID_MISMATCH', roleProgramErrors.length === 0 ? 'all signature programIds match roles' : roleProgramErrors.join('; '));

  // 6. Per-venue distinct approvers, threshold, proposalIndex consistency, and slot ordering
  for (const v of doc.venues) {
    const checkPhase = (phaseName, createRec, approvals, executeRec, fillRec, expectedIdx) => {
      const approvers = [];
      if (createRec.bundledApprove) approvers.push(createRec.signer);
      for (const a of approvals) approvers.push(a.signer);

      const distinct = new Set(approvers);
      const dupesOk = distinct.size === approvers.length;
      push(
        `${v.venue}.${phaseName}.distinct-approvers`,
        dupesOk,
        'DUPLICATE_APPROVER',
        dupesOk ? `${distinct.size} distinct approver(s)` : `duplicate approver in ${v.venue}.${phaseName}: ${approvers.join(', ')}`,
      );

      const thresholdOk = distinct.size >= doc.squadron.threshold;
      push(
        `${v.venue}.${phaseName}.threshold-count`,
        thresholdOk,
        'INSUFFICIENT_APPROVALS',
        thresholdOk
          ? `${distinct.size} >= threshold ${doc.squadron.threshold}`
          : `only ${distinct.size} distinct approval(s), threshold requires ${doc.squadron.threshold}`,
      );

      // Proposal index annotations
      const idxErrors = [];
      for (const r of [createRec, ...approvals, executeRec, ...(fillRec ? [fillRec] : [])]) {
        if (r.proposalIndex !== undefined && r.proposalIndex !== expectedIdx) {
          idxErrors.push(`${r.role} has proposalIndex ${r.proposalIndex}, expected ${expectedIdx}`);
        }
      }
      push(`${v.venue}.${phaseName}.proposal-index-consistent`, idxErrors.length === 0, 'PROPOSAL_INDEX_MISMATCH', idxErrors.length === 0 ? `proposal #${expectedIdx}` : idxErrors.join('; '));

      // Slot ordering
      const slotErrors = [];
      for (const a of approvals) {
        if (a.slot < createRec.slot) slotErrors.push(`approval slot ${a.slot} < create slot ${createRec.slot}`);
        if (executeRec.slot < a.slot) slotErrors.push(`execute slot ${executeRec.slot} < approval slot ${a.slot}`);
      }
      if (executeRec.slot < createRec.slot) slotErrors.push(`execute slot ${executeRec.slot} < create slot ${createRec.slot}`);
      if (fillRec && fillRec.slot < executeRec.slot) slotErrors.push(`keeperFill slot ${fillRec.slot} < execute slot ${executeRec.slot}`);
      push(
        `${v.venue}.${phaseName}.slot-order`,
        slotErrors.length === 0,
        'SLOT_ORDER_INVALID',
        slotErrors.length === 0
          ? `slots ${createRec.slot} <= ${Math.max(...approvals.map(a => a.slot))} <= ${executeRec.slot}${fillRec ? ` <= ${fillRec.slot}` : ''}`
          : slotErrors.join('; '),
      );
    };

    checkPhase('open', v.create, v.approvals, v.execute, v.keeperFill, v.openProposalIndex);
    checkPhase('close', v.close.create, v.close.approvals, v.close.execute, v.close.keeperFill, v.closeProposalIndex);

    // Cross-phase slot ordering: close execute cannot precede open settlement
    const openSettledSlot = v.keeperFill ? v.keeperFill.slot : v.execute.slot;
    const crossOk = v.close.execute.slot >= openSettledSlot && v.close.create.slot >= v.create.slot;
    push(
      `${v.venue}.open-before-close`,
      crossOk,
      'SLOT_ORDER_INVALID',
      crossOk
        ? `open settled @${openSettledSlot} <= close execute @${v.close.execute.slot}`
        : `close execute @${v.close.execute.slot} precedes open settlement @${openSettledSlot} or close create @${v.close.create.slot} < open create @${v.create.slot}`,
    );
  }

  // 7. Ledger arithmetic & fee/rent tolerance (exact BigInt)
  const beforeSol = BigInt(doc.ledger.before.vaultLamports);
  const afterSol = BigInt(doc.ledger.after.vaultLamports);
  const beforeUsdc = BigInt(doc.ledger.before.vaultUsdcRaw);
  const afterUsdc = BigInt(doc.ledger.after.vaultUsdcRaw);
  const actualSolDelta = afterSol - beforeSol;
  const actualUsdcDelta = afterUsdc - beforeUsdc;

  const deltaMatch =
    actualSolDelta.toString() === doc.ledger.delta.vaultLamports &&
    actualUsdcDelta.toString() === doc.ledger.delta.vaultUsdcRaw;
  push(
    'ledger-delta-math',
    deltaMatch,
    'LEDGER_MISMATCH',
    deltaMatch
      ? `solDelta=${actualSolDelta.toString()} usdcDelta=${actualUsdcDelta.toString()}`
      : `delta mismatch: computed (${actualSolDelta}, ${actualUsdcDelta}) != recorded (${doc.ledger.delta.vaultLamports}, ${doc.ledger.delta.vaultUsdcRaw})`,
  );

  const maxSolLoss = BigInt(doc.ledger.tolerance.maxSolLossLamports);
  const maxUsdcLoss = BigInt(doc.ledger.tolerance.maxUsdcLossRaw);
  const solLoss = beforeSol > afterSol ? beforeSol - afterSol : 0n;
  const usdcLoss = beforeUsdc > afterUsdc ? beforeUsdc - afterUsdc : 0n;
  const tolErrors = [];
  if (solLoss > maxSolLoss) tolErrors.push(`vault SOL loss ${solLoss} lamports exceeds tolerance ${maxSolLoss}`);
  if (usdcLoss > maxUsdcLoss) tolErrors.push(`vault USDC loss ${usdcLoss} raw exceeds tolerance ${maxUsdcLoss}`);
  if (doc.ledger.tolerance.expectedVaultSolDeltaLamports !== undefined) {
    const expSol = BigInt(doc.ledger.tolerance.expectedVaultSolDeltaLamports);
    const diff = actualSolDelta >= expSol ? actualSolDelta - expSol : expSol - actualSolDelta;
    if (diff > maxSolLoss) tolErrors.push(`vault SOL delta ${actualSolDelta} differs from expected ${expSol} by ${diff} > ${maxSolLoss}`);
  }
  if (doc.ledger.tolerance.expectedVaultUsdcDeltaRaw !== undefined) {
    const expUsdc = BigInt(doc.ledger.tolerance.expectedVaultUsdcDeltaRaw);
    const diff = actualUsdcDelta >= expUsdc ? actualUsdcDelta - expUsdc : expUsdc - actualUsdcDelta;
    if (diff > maxUsdcLoss) tolErrors.push(`vault USDC delta ${actualUsdcDelta} differs from expected ${expUsdc} by ${diff} > ${maxUsdcLoss}`);
  }
  push(
    'ledger-tolerance',
    tolErrors.length === 0,
    'LEDGER_TOLERANCE_EXCEEDED',
    tolErrors.length === 0
      ? `solLoss=${solLoss}/${maxSolLoss} lamports, usdcLoss=${usdcLoss}/${maxUsdcLoss} raw`
      : tolErrors.join('; '),
  );

  return checks;
}

/**
 * Dual-endpoint read-only Solana JSON-RPC client with:
 * - Strict endpoint independence validation (`checkEndpointPair`)
 * - Read-only method allow-list
 * - Exponential backoff on HTTP 429 / 5xx respecting `Retry-After`
 * - Hard request budget cap across both endpoints
 * - Byte/structural agreement enforcement on every call
 */
export function createDualRpcClient(endpoints, options = {}) {
  if (!Array.isArray(endpoints) || endpoints.length !== 2) {
    throw new Error('Exactly two independent RPC endpoints are required');
  }
  const [ep0, ep1] = endpoints;
  const pairCheck = checkEndpointPair(ep0, ep1);
  if (!pairCheck.ok) {
    const err = new Error(`Invalid RPC endpoint pair (${pairCheck.problem}): requires two distinct independent HTTPS endpoints`);
    err.code = 'INVALID_ENDPOINT_PAIR';
    throw err;
  }
  for (const ep of endpoints) {
    const url = new URL(ep);
    if (url.username || url.password) throw new Error('RPC endpoints must not embed credentials');
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRequests = options.maxRequests ?? 100;
  const maxRetries = options.maxRetries ?? 4;
  const baseBackoffMs = options.baseBackoffMs ?? 600;
  const sleepFn = options.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));

  let requestCount = 0;
  let retriesCount = 0;
  let idCounter = 0;

  async function callSingle(endpoint, method, params) {
    if (!READ_ONLY_METHODS.has(method)) {
      throw new Error(`Refused non-read-only RPC method: ${method}`);
    }
    let attempt = 0;
    while (true) {
      if (requestCount >= maxRequests) {
        const err = new Error(`RPC request budget exceeded (${requestCount}/${maxRequests})`);
        err.code = 'REQUEST_BUDGET_EXCEEDED';
        throw err;
      }
      requestCount += 1;
      const reqId = ++idCounter;
      let response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
        });
      } catch (cause) {
        if (attempt < maxRetries) {
          attempt += 1;
          retriesCount += 1;
          await sleepFn(baseBackoffMs * (2 ** (attempt - 1)));
          continue;
        }
        const err = new Error(`${method} transport failed on ${new URL(endpoint).origin}: ${cause.message}`);
        err.code = 'RPC_TRANSPORT_ERROR';
        throw err;
      }

      if (response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) {
        if (attempt < maxRetries) {
          attempt += 1;
          retriesCount += 1;
          const retryAfter = Number(response.headers?.get?.('retry-after'));
          const delayMs = Number.isFinite(retryAfter) && retryAfter >= 0
            ? Math.min(retryAfter * 1000, 15_000)
            : baseBackoffMs * (2 ** (attempt - 1));
          await sleepFn(delayMs);
          continue;
        }
        const err = new Error(`${method}: HTTP ${response.status} on ${new URL(endpoint).origin} after ${attempt} retries`);
        err.code = 'RPC_RATE_LIMITED';
        throw err;
      }

      if (!response.ok) {
        const err = new Error(`${method}: HTTP ${response.status} on ${new URL(endpoint).origin}`);
        err.code = 'RPC_HTTP_ERROR';
        throw err;
      }

      const body = await response.json();
      if (body?.error) {
        const code = body.error.code;
        if ((code === 429 || code === -32005 || code === -32029) && attempt < maxRetries) {
          attempt += 1;
          retriesCount += 1;
          await sleepFn(baseBackoffMs * (2 ** (attempt - 1)));
          continue;
        }
        const err = new Error(`${method} RPC error on ${new URL(endpoint).origin}: ${body.error.message ?? JSON.stringify(body.error)}`);
        err.code = 'RPC_ERROR';
        throw err;
      }
      if (body?.jsonrpc !== '2.0' || body?.id !== reqId || !Object.hasOwn(body, 'result')) {
        const err = new Error(`${method}: malformed JSON-RPC envelope from ${new URL(endpoint).origin}`);
        err.code = 'RPC_MALFORMED';
        throw err;
      }
      return body.result;
    }
  }

  function normalizeTxForComparison(tx) {
    if (!tx) return null;
    const msg = tx.transaction?.message;
    const meta = tx.meta;
    return {
      slot: tx.slot,
      signatures: tx.transaction?.signatures ?? null,
      header: msg?.header ?? null,
      accountKeys: msg?.accountKeys ?? null,
      recentBlockhash: msg?.recentBlockhash ?? null,
      instructions: (msg?.instructions ?? []).map(ix => ({
        programIdIndex: ix.programIdIndex,
        accounts: ix.accounts,
        data: ix.data,
      })),
      addressTableLookups: msg?.addressTableLookups ?? [],
      err: meta?.err ?? null,
      fee: meta?.fee ?? null,
      preBalances: meta?.preBalances ?? null,
      postBalances: meta?.postBalances ?? null,
      loadedAddresses: meta?.loadedAddresses ?? { writable: [], readonly: [] },
      innerInstructions: (meta?.innerInstructions ?? []).map(g => ({
        index: g.index,
        instructions: (g.instructions ?? []).map(ix => ({
          programIdIndex: ix.programIdIndex,
          accounts: ix.accounts,
          data: ix.data,
        })),
      })),
      preTokenBalances: (meta?.preTokenBalances ?? []).map(b => ({
        accountIndex: b.accountIndex,
        mint: b.mint,
        owner: b.owner,
        amount: b.uiTokenAmount?.amount ?? null,
      })),
      postTokenBalances: (meta?.postTokenBalances ?? []).map(b => ({
        accountIndex: b.accountIndex,
        mint: b.mint,
        owner: b.owner,
        amount: b.uiTokenAmount?.amount ?? null,
      })),
    };
  }

  return {
    endpoints: [new URL(ep0).origin, new URL(ep1).origin],
    stats: () => ({ requests: requestCount, retries: retriesCount, budget: maxRequests }),

    async getSignatureStatusesVerified(signatures) {
      const params = [signatures, { searchTransactionHistory: true }];
      const [r0, r1] = await Promise.all([
        callSingle(ep0, 'getSignatureStatuses', params),
        callSingle(ep1, 'getSignatureStatuses', params),
      ]);
      const v0 = r0?.value;
      const v1 = r1?.value;
      if (!Array.isArray(v0) || !Array.isArray(v1) || v0.length !== signatures.length || v1.length !== signatures.length) {
        const err = new Error('getSignatureStatuses returned mismatched array length');
        err.code = 'RPC_MALFORMED';
        throw err;
      }
      const statuses = [];
      for (let i = 0; i < signatures.length; i++) {
        const s0 = v0[i];
        const s1 = v1[i];
        const norm0 = s0 ? { slot: s0.slot, err: s0.err, confirmationStatus: s0.confirmationStatus } : null;
        const norm1 = s1 ? { slot: s1.slot, err: s1.err, confirmationStatus: s1.confirmationStatus } : null;
        if (!isDeepStrictEqual(norm0, norm1)) {
          const err = new Error(`Endpoints disagree on status for ${signatures[i]}: ${JSON.stringify(norm0)} vs ${JSON.stringify(norm1)}`);
          err.code = 'ENDPOINTS_DISAGREE';
          throw err;
        }
        statuses.push(norm0);
      }
      return statuses;
    },

    async getTransactionVerified(signature) {
      const params = [signature, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 }];
      const [t0, t1] = await Promise.all([
        callSingle(ep0, 'getTransaction', params),
        callSingle(ep1, 'getTransaction', params),
      ]);
      const n0 = normalizeTxForComparison(t0);
      const n1 = normalizeTxForComparison(t1);
      if (!isDeepStrictEqual(n0, n1)) {
        const err = new Error(`Endpoints disagree on finalized transaction ${signature}`);
        err.code = 'ENDPOINTS_DISAGREE';
        throw err;
      }
      return t0;
    },

    async getMultipleAccountsVerified(addresses) {
      if (addresses.length === 0) return [];
      const params = [addresses, { commitment: 'finalized', encoding: 'base64' }];
      const [r0, r1] = await Promise.all([
        callSingle(ep0, 'getMultipleAccounts', params),
        callSingle(ep1, 'getMultipleAccounts', params),
      ]);
      const v0 = r0?.value;
      const v1 = r1?.value;
      if (!Array.isArray(v0) || !Array.isArray(v1) || v0.length !== addresses.length || v1.length !== addresses.length) {
        const err = new Error('getMultipleAccounts returned mismatched length');
        err.code = 'RPC_MALFORMED';
        throw err;
      }
      const slot0 = r0?.context?.slot ?? 0;
      const slot1 = r1?.context?.slot ?? 0;
      const out = [];
      for (let i = 0; i < addresses.length; i++) {
        const a0 = v0[i];
        const a1 = v1[i];
        if ((a0 === null) !== (a1 === null)) {
          const err = new Error(`Endpoints disagree on existence of account ${addresses[i]}`);
          err.code = 'ENDPOINTS_DISAGREE';
          throw err;
        }
        if (a0 === null) {
          out.push(null);
          continue;
        }
        const data0 = Array.isArray(a0.data) ? a0.data[0] : a0.data;
        const data1 = Array.isArray(a1.data) ? a1.data[0] : a1.data;
        if (a0.owner !== a1.owner || a0.executable !== a1.executable || String(a0.lamports) !== String(a1.lamports) || data0 !== data1) {
          const err = new Error(`Endpoints disagree on account bytes/metadata for ${addresses[i]}`);
          err.code = 'ENDPOINTS_DISAGREE';
          throw err;
        }
        out.push({
          address: addresses[i],
          owner: a0.owner,
          lamports: String(a0.lamports),
          executable: Boolean(a0.executable),
          dataB64: data0,
          slot: Math.min(slot0, slot1),
        });
      }
      return out;
    },
  };
}
