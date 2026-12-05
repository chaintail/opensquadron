import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AddressLookupTableAccount, PublicKey } from '@solana/web3.js';
import { AssetRefSchema, DecodedActionSchema, IxSchema, RiskFlagSchema } from '@opensquadron/contracts';
import type { AssetRef, DecodedAction, Ix, RiskFlag } from '@opensquadron/contracts';
import { createDecoderRegistry, decodeInstructions, decompileStoredMessage, describe } from '@opensquadron/decode';
import type { DecodeContext, Description } from '@opensquadron/decode';
import { JUPITER_PROGRAM_ID, decode as decodeJupiter } from '@opensquadron/venue-jupiter';
import { decodePercolatorInstruction } from '@opensquadron/venue-percolator';
import { decodePhoenixInstruction, decodePhoenixInstructions } from '@opensquadron/venue-phoenix';
import { canonicalJson, diffJson, sha256Hex } from './canonical.ts';
import type { JsonDifference } from './canonical.ts';
import type { GeneratedCorpus, LookupTableSpec, SerializedDecodeContext } from './generator.ts';

export const CORE_VECTOR_FILES = [
  'system.json',
  'token.json',
  'token-2022.json',
  'ata.json',
  'compute-budget.json',
  'memo.json',
] as const;

export interface DiffCaseRecord {
  id: string;
  section: 'decodeCore' | 'decodeJupiter' | 'decodePercolator' | 'decodePhoenix' | 'squadsMessages' | 'generatedMessages';
  resolvedInstructions?: Ix[];
  decompileRejected?: boolean;
  actions: DecodedAction[];
  flags: RiskFlag[];
  descriptions: Description[];
}

export interface DiffSectionSummary {
  count: number;
  sha256: string;
  caseHashes: Record<string, string>;
}

export interface DiffHashManifest {
  format: 'opensquadron-diff-hashes-v1';
  runtime: 'typescript' | 'kotlin';
  totalCases: number;
  overallSha256: string;
  inputs: Record<string, string>;
  sections: {
    decodeCore: DiffSectionSummary;
    decodeJupiter: DiffSectionSummary;
    decodePercolator: DiffSectionSummary;
    decodePhoenix: DiffSectionSummary;
    squadsMessages: DiffSectionSummary;
    generatedMessages: DiffSectionSummary;
  };
  stats: {
    totalInstructions: number;
    totalActions: number;
    totalFlags: number;
    actionKindCounts: Record<string, number>;
    flagCodeCounts: Record<string, number>;
    unknownActions: number;
  };
}

export interface TsDiffRunResult {
  manifest: DiffHashManifest;
  records: DiffCaseRecord[];
  vectorExpectationChecks: {
    decodeCoreMatched: number;
    decodeJupiterMatched: number;
    decodePercolatorMatched: number;
    decodePercolatorVen04Matched: number;
    decodePercolatorMessagesMatched: number;
    decodePhoenixSingleMatched: number;
    decodePhoenixSequenceMatched: number;
    decodePhoenixVen07Matched: number;
    decodePhoenixVen07MessagesMatched: number;
    squadsMessagesMatched: number;
  };
}

export function createDifferentialTsRegistry() {
  return createDecoderRegistry().register(JUPITER_PROGRAM_ID, ix => {
    const action = decodeJupiter(ix);
    return action ? { actions: [action], flags: [] } : null;
  });
}

interface SerializedPercolatorContext {
  vault?: string;
  portfolioOwners?: Record<string, string>;
  squadronKeys?: string[];
  requireVerifiedOwners?: boolean;
}

function toDecodeContext(raw?: Partial<SerializedDecodeContext> & SerializedPercolatorContext): DecodeContext {
  if (!raw) return {};
  const toMap = (entries: Record<string, unknown>): Map<string, AssetRef> =>
    new Map(Object.entries(entries).map(([k, v]) => [k, AssetRefSchema.parse(v)]));
  return {
    ...(raw.assets ? { assets: toMap(raw.assets) } : {}),
    ...(raw.tokenAccounts ? { tokenAccounts: toMap(raw.tokenAccounts) } : {}),
    ...(raw.vault !== undefined ? { vault: raw.vault } : {}),
    ...(raw.portfolioOwners !== undefined ? { percolatorPortfolioOwners: new Map(Object.entries(raw.portfolioOwners)) } : {}),
    ...(raw.squadronKeys !== undefined ? { squadronKeys: new Set(raw.squadronKeys) } : {}),
    ...(raw.requireVerifiedOwners !== undefined ? { requireVerifiedPortfolioOwners: raw.requireVerifiedOwners } : {}),
  };
}

function toLookupTables(specs: readonly LookupTableSpec[]): AddressLookupTableAccount[] {
  return specs.map(spec => new AddressLookupTableAccount({
    key: new PublicKey(spec.key),
    state: {
      addresses: spec.addresses.map(addr => new PublicKey(addr)),
      deactivationSlot: 18_446_744_073_709_551_615n,
      lastExtendedSlot: 0,
      lastExtendedSlotStartIndex: 0,
      authority: undefined,
    },
  }));
}

async function readVerifiedJson(
  repoRoot: string,
  relPath: string,
  inputs: Record<string, string>,
): Promise<unknown> {
  const bytes = await readFile(join(repoRoot, relPath));
  inputs[relPath] = sha256Hex(bytes);
  return JSON.parse(bytes.toString('utf8'));
}

async function verifyManifest(
  repoRoot: string,
  familyDir: string,
  inputs: Record<string, string>,
): Promise<Record<string, { sha256: string; cases?: number }>> {
  const manifestRel = `${familyDir}/manifest.json`;
  const manifest = await readVerifiedJson(repoRoot, manifestRel, inputs) as {
    files: Record<string, { sha256: string; cases?: number }>;
  };
  if (!manifest?.files || typeof manifest.files !== 'object') {
    throw new Error(`Invalid manifest at ${manifestRel}`);
  }
  return manifest.files;
}

function validateAndDescribe(actions: DecodedAction[], flags: RiskFlag[]): Description[] {
  for (const action of actions) DecodedActionSchema.parse(action);
  for (const flag of flags) RiskFlagSchema.parse(flag);
  return actions.map(action => describe(action));
}

export async function runTypeScriptDiff(repoRoot: string, corpusRelPath = 'tools/proof/diff/corpus/generated-500.json'): Promise<TsDiffRunResult> {
  const registry = createDifferentialTsRegistry();
  const inputs: Record<string, string> = {};
  const records: DiffCaseRecord[] = [];
  let decodeCoreMatched = 0;
  let decodeJupiterMatched = 0;
  let decodePercolatorMatched = 0;
  let decodePercolatorVen04Matched = 0;
  let decodePercolatorMessagesMatched = 0;
  let decodePhoenixSingleMatched = 0;
  let decodePhoenixSequenceMatched = 0;
  let decodePhoenixVen07Matched = 0;
  let decodePhoenixVen07MessagesMatched = 0;
  let squadsMessagesMatched = 0;
  const instructionCountsByCase = new Map<string, number>();

  // 1. Committed F-05 decode-core vectors (95 cases)
  const coreManifest = await verifyManifest(repoRoot, 'packages/vectors/out/decode-core', inputs);
  for (const fileName of CORE_VECTOR_FILES) {
    const relPath = `packages/vectors/out/decode-core/${fileName}`;
    const doc = await readVerifiedJson(repoRoot, relPath, inputs) as {
      cases: Array<{
        name: string;
        input: { instruction: Ix; context: SerializedDecodeContext };
        expected: DecodedAction[];
      }>;
    };
    const expectedEntry = coreManifest[fileName];
    if (!expectedEntry || inputs[relPath] !== expectedEntry.sha256) {
      throw new Error(`Manifest hash mismatch for ${relPath}`);
    }
    if (expectedEntry.cases !== undefined && doc.cases.length !== expectedEntry.cases) {
      throw new Error(`Manifest case count mismatch for ${relPath}`);
    }
    for (const c of doc.cases) {
      const ix = IxSchema.parse(c.input.instruction);
      const result = registry.decode(ix, toDecodeContext(c.input.context));
      const descriptions = validateAndDescribe(result.actions, result.flags);
      const expDiffs = diffJson(c.expected, result.actions);
      if (expDiffs.length > 0) {
        throw new Error(`decode-core/${fileName}/${c.name} disagreed with vector expected: ${canonicalJson(expDiffs[0])}`);
      }
      decodeCoreMatched++;
      records.push({
        id: `decode-core/${fileName}/${c.name}`,
        section: 'decodeCore',
        actions: result.actions,
        flags: result.flags,
        descriptions,
      });
    }
  }

  // 2. Committed F-10 decode-jupiter vectors (12 cases)
  const jupManifest = await verifyManifest(repoRoot, 'packages/vectors/out/decode-jupiter', inputs);
  {
    const relPath = 'packages/vectors/out/decode-jupiter/ix.json';
    const doc = await readVerifiedJson(repoRoot, relPath, inputs) as {
      cases: Array<{ name: string; input: Ix; expected: DecodedAction }>;
    };
    const expectedEntry = jupManifest['ix.json'];
    if (!expectedEntry || inputs[relPath] !== expectedEntry.sha256) {
      throw new Error(`Manifest hash mismatch for ${relPath}`);
    }
    for (const c of doc.cases) {
      const ix = IxSchema.parse(c.input);
      const result = registry.decode(ix, {});
      const descriptions = validateAndDescribe(result.actions, result.flags);
      const expDiffs = diffJson([c.expected], result.actions);
      if (expDiffs.length > 0) {
        throw new Error(`decode-jupiter/ix.json/${c.name} disagreed with vector expected: ${canonicalJson(expDiffs[0])}`);
      }
      decodeJupiterMatched++;
      records.push({
        id: `decode-jupiter/ix.json/${c.name}`,
        section: 'decodeJupiter',
        actions: result.actions,
        flags: result.flags,
        descriptions,
      });
    }
  }

  // 2a. Committed F-12 / DEC-MIRROR decode-percolator vectors (33 ix + 15 ven04 + 4 ven04 messages = 52 cases)
  const percManifest = await verifyManifest(repoRoot, 'packages/vectors/out/decode-percolator', inputs);
  {
    const ixRelPath = 'packages/vectors/out/decode-percolator/ix.json';
    const ixDoc = await readVerifiedJson(repoRoot, ixRelPath, inputs) as {
      cases: Array<{
        name: string;
        context?: SerializedPercolatorContext;
        input: Ix;
        expected: DecodedAction;
        expectedFlags: RiskFlag[];
      }>;
    };
    const ixEntry = percManifest['ix.json'];
    if (!ixEntry || inputs[ixRelPath] !== ixEntry.sha256) {
      throw new Error(`Manifest hash mismatch for ${ixRelPath}`);
    }
    if (ixEntry.cases !== undefined && ixDoc.cases.length !== ixEntry.cases) {
      throw new Error(`Manifest case count mismatch for ${ixRelPath}`);
    }
    for (const c of ixDoc.cases) {
      const ix = IxSchema.parse(c.input);
      const ctx = toDecodeContext(c.context);
      const coreResult = registry.decode(ix, ctx);
      const venueResult = decodePercolatorInstruction(ix, ctx);
      const parityDiffs = diffJson(coreResult, venueResult);
      if (parityDiffs.length > 0) {
        throw new Error(`decode-percolator/ix.json/${c.name} core vs venue decoder mismatch: ${canonicalJson(parityDiffs[0])}`);
      }
      const expActionDiffs = diffJson([c.expected], coreResult.actions);
      if (expActionDiffs.length > 0) {
        throw new Error(`decode-percolator/ix.json/${c.name} disagreed with vector expected: ${canonicalJson(expActionDiffs[0])}`);
      }
      const expFlagDiffs = diffJson(c.expectedFlags, coreResult.flags);
      if (expFlagDiffs.length > 0) {
        throw new Error(`decode-percolator/ix.json/${c.name} disagreed with vector expectedFlags: ${canonicalJson(expFlagDiffs[0])}`);
      }
      const descriptions = validateAndDescribe(coreResult.actions, coreResult.flags);
      decodePercolatorMatched++;
      records.push({
        id: `decode-percolator/ix.json/${c.name}`,
        section: 'decodePercolator',
        actions: coreResult.actions,
        flags: coreResult.flags,
        descriptions,
      });
    }

    const ven04RelPath = 'packages/vectors/out/decode-percolator/ven04.json';
    const ven04Doc = await readVerifiedJson(repoRoot, ven04RelPath, inputs) as {
      cases: Array<{
        name: string;
        context?: SerializedPercolatorContext;
        input: Ix;
        expected: DecodedAction;
        expectedFlags: RiskFlag[];
      }>;
      storedMessages: Array<{
        name: string;
        encoding: 'borsh' | 'compact';
        compactHex: string;
        context?: SerializedPercolatorContext;
        expectedActions: DecodedAction[];
        expectedFlags: RiskFlag[];
      }>;
    };
    const ven04Entry = percManifest['ven04.json'];
    if (!ven04Entry || inputs[ven04RelPath] !== ven04Entry.sha256) {
      throw new Error(`Manifest hash mismatch for ${ven04RelPath}`);
    }
    if (ven04Entry.cases !== undefined && ven04Doc.cases.length !== ven04Entry.cases) {
      throw new Error(`Manifest case count mismatch for ${ven04RelPath}`);
    }
    for (const c of ven04Doc.cases) {
      const ix = IxSchema.parse(c.input);
      const ctx = toDecodeContext(c.context);
      const coreResult = registry.decode(ix, ctx);
      const venueResult = decodePercolatorInstruction(ix, ctx);
      const parityDiffs = diffJson(coreResult, venueResult);
      if (parityDiffs.length > 0) {
        throw new Error(`decode-percolator/ven04.json/${c.name} core vs venue decoder mismatch: ${canonicalJson(parityDiffs[0])}`);
      }
      const expActionDiffs = diffJson([c.expected], coreResult.actions);
      if (expActionDiffs.length > 0) {
        throw new Error(`decode-percolator/ven04.json/${c.name} disagreed with vector expected: ${canonicalJson(expActionDiffs[0])}`);
      }
      const expFlagDiffs = diffJson(c.expectedFlags, coreResult.flags);
      if (expFlagDiffs.length > 0) {
        throw new Error(`decode-percolator/ven04.json/${c.name} disagreed with vector expectedFlags: ${canonicalJson(expFlagDiffs[0])}`);
      }
      const descriptions = validateAndDescribe(coreResult.actions, coreResult.flags);
      decodePercolatorVen04Matched++;
      records.push({
        id: `decode-percolator/ven04.json/${c.name}`,
        section: 'decodePercolator',
        actions: coreResult.actions,
        flags: coreResult.flags,
        descriptions,
      });
    }
    for (const msg of ven04Doc.storedMessages) {
      const bytes = new Uint8Array(Buffer.from(msg.compactHex, 'hex'));
      const resolved = decompileStoredMessage(bytes, { encoding: msg.encoding });
      const decoded = decodeInstructions(resolved, toDecodeContext(msg.context), registry);
      const expActionDiffs = diffJson(msg.expectedActions, decoded.actions);
      if (expActionDiffs.length > 0) {
        throw new Error(`decode-percolator/ven04.json/msg/${msg.name} disagreed with expectedActions: ${canonicalJson(expActionDiffs[0])}`);
      }
      const expFlagDiffs = diffJson(msg.expectedFlags, decoded.flags);
      if (expFlagDiffs.length > 0) {
        throw new Error(`decode-percolator/ven04.json/msg/${msg.name} disagreed with expectedFlags: ${canonicalJson(expFlagDiffs[0])}`);
      }
      const descriptions = validateAndDescribe(decoded.actions, decoded.flags);
      decodePercolatorMessagesMatched++;
      records.push({
        id: `decode-percolator/ven04.json/msg/${msg.name}`,
        section: 'decodePercolator',
        resolvedInstructions: resolved,
        actions: decoded.actions,
        flags: decoded.flags,
        descriptions,
      });
    }
  }

  // 2b. Committed VEN-07 decode-phoenix single (40), sequence (6), ven07 single (10) and ven07 messages (8) = 64 cases
  const phxManifest = await verifyManifest(repoRoot, 'packages/vectors/out/decode-phoenix', inputs);
  {
    const singleRelPath = 'packages/vectors/out/decode-phoenix/ix.json';
    const singleDoc = await readVerifiedJson(repoRoot, singleRelPath, inputs) as {
      cases: Array<{ name: string; input: Ix; expected: DecodedAction; expectedFlags: RiskFlag[] }>;
    };
    const singleEntry = phxManifest['ix.json'];
    if (!singleEntry || inputs[singleRelPath] !== singleEntry.sha256) {
      throw new Error(`Manifest hash mismatch for ${singleRelPath}`);
    }
    if (singleEntry.cases !== undefined && singleDoc.cases.length !== singleEntry.cases) {
      throw new Error(`Manifest case count mismatch for ${singleRelPath}`);
    }
    for (const c of singleDoc.cases) {
      const ix = IxSchema.parse(c.input);
      const coreResult = registry.decode(ix, {});
      const venueResult = decodePhoenixInstruction(ix);
      const parityDiffs = diffJson(coreResult, venueResult);
      if (parityDiffs.length > 0) {
        throw new Error(`decode-phoenix/ix.json/${c.name} core vs venue decoder mismatch: ${canonicalJson(parityDiffs[0])}`);
      }
      const expActionDiffs = diffJson([c.expected], coreResult.actions);
      if (expActionDiffs.length > 0) {
        throw new Error(`decode-phoenix/ix.json/${c.name} disagreed with vector expected: ${canonicalJson(expActionDiffs[0])}`);
      }
      const expFlagDiffs = diffJson(c.expectedFlags, coreResult.flags);
      if (expFlagDiffs.length > 0) {
        throw new Error(`decode-phoenix/ix.json/${c.name} disagreed with vector expectedFlags: ${canonicalJson(expFlagDiffs[0])}`);
      }
      const descriptions = validateAndDescribe(coreResult.actions, coreResult.flags);
      decodePhoenixSingleMatched++;
      records.push({
        id: `decode-phoenix/ix.json/${c.name}`,
        section: 'decodePhoenix',
        actions: coreResult.actions,
        flags: coreResult.flags,
        descriptions,
      });
    }

    const seqRelPath = 'packages/vectors/out/decode-phoenix/withdraw-approval.json';
    const seqDoc = await readVerifiedJson(repoRoot, seqRelPath, inputs) as {
      cases: Array<{ name: string; inputs: Ix[]; expectedActions: DecodedAction[]; expectedFlags: RiskFlag[] }>;
    };
    const seqEntry = phxManifest['withdraw-approval.json'];
    if (!seqEntry || inputs[seqRelPath] !== seqEntry.sha256) {
      throw new Error(`Manifest hash mismatch for ${seqRelPath}`);
    }
    if (seqEntry.cases !== undefined && seqDoc.cases.length !== seqEntry.cases) {
      throw new Error(`Manifest case count mismatch for ${seqRelPath}`);
    }
    for (const c of seqDoc.cases) {
      const ixs = c.inputs.map(item => IxSchema.parse(item));
      const result = decodePhoenixInstructions(ixs);
      const expActionDiffs = diffJson(c.expectedActions, result.actions);
      if (expActionDiffs.length > 0) {
        throw new Error(`decode-phoenix/withdraw-approval.json/${c.name} disagreed with expectedActions: ${canonicalJson(expActionDiffs[0])}`);
      }
      const expFlagDiffs = diffJson(c.expectedFlags, result.flags);
      if (expFlagDiffs.length > 0) {
        throw new Error(`decode-phoenix/withdraw-approval.json/${c.name} disagreed with expectedFlags: ${canonicalJson(expFlagDiffs[0])}`);
      }
      const descriptions = validateAndDescribe(result.actions, result.flags);
      decodePhoenixSequenceMatched++;
      const id = `decode-phoenix/withdraw-approval.json/${c.name}`;
      instructionCountsByCase.set(id, ixs.length);
      records.push({
        id,
        section: 'decodePhoenix',
        actions: result.actions,
        flags: result.flags,
        descriptions,
      });
    }

    const ven07RelPath = 'packages/vectors/out/decode-phoenix/ven07.json';
    const ven07Doc = await readVerifiedJson(repoRoot, ven07RelPath, inputs) as {
      cases: Array<{ name: string; input: Ix; expected: DecodedAction; expectedFlags: RiskFlag[] }>;
      storedMessages: Array<{
        name: string;
        encoding: 'borsh' | 'compact';
        compactHex: string;
        inputs: Ix[];
        expectedActions: DecodedAction[];
        expectedFlags: RiskFlag[];
      }>;
    };
    const ven07Entry = phxManifest['ven07.json'];
    if (!ven07Entry || inputs[ven07RelPath] !== ven07Entry.sha256) {
      throw new Error(`Manifest hash mismatch for ${ven07RelPath}`);
    }
    if (ven07Entry.cases !== undefined && ven07Doc.cases.length !== ven07Entry.cases) {
      throw new Error(`Manifest case count mismatch for ${ven07RelPath}`);
    }
    for (const c of ven07Doc.cases) {
      const ix = IxSchema.parse(c.input);
      const result = decodePhoenixInstruction(ix);
      const expActionDiffs = diffJson([c.expected], result.actions);
      if (expActionDiffs.length > 0) {
        throw new Error(`decode-phoenix/ven07.json/${c.name} disagreed with vector expected: ${canonicalJson(expActionDiffs[0])}`);
      }
      const expFlagDiffs = diffJson(c.expectedFlags, result.flags);
      if (expFlagDiffs.length > 0) {
        throw new Error(`decode-phoenix/ven07.json/${c.name} disagreed with vector expectedFlags: ${canonicalJson(expFlagDiffs[0])}`);
      }
      const descriptions = validateAndDescribe(result.actions, result.flags);
      decodePhoenixVen07Matched++;
      records.push({
        id: `decode-phoenix/ven07.json/${c.name}`,
        section: 'decodePhoenix',
        actions: result.actions,
        flags: result.flags,
        descriptions,
      });
    }
    for (const msg of ven07Doc.storedMessages) {
      const bytes = new Uint8Array(Buffer.from(msg.compactHex, 'hex'));
      const resolved = decompileStoredMessage(bytes, { encoding: msg.encoding });
      const expectedInputs = msg.inputs.map(item => IxSchema.parse(item));
      const resDiffs = diffJson(expectedInputs, resolved);
      if (resDiffs.length > 0) {
        throw new Error(`decode-phoenix/ven07.json/msg/${msg.name} resolved mismatch: ${canonicalJson(resDiffs[0])}`);
      }
      const result = decodePhoenixInstructions(resolved);
      const expActionDiffs = diffJson(msg.expectedActions, result.actions);
      if (expActionDiffs.length > 0) {
        throw new Error(`decode-phoenix/ven07.json/msg/${msg.name} disagreed with expectedActions: ${canonicalJson(expActionDiffs[0])}`);
      }
      const expFlagDiffs = diffJson(msg.expectedFlags, result.flags);
      if (expFlagDiffs.length > 0) {
        throw new Error(`decode-phoenix/ven07.json/msg/${msg.name} disagreed with expectedFlags: ${canonicalJson(expFlagDiffs[0])}`);
      }
      const descriptions = validateAndDescribe(result.actions, result.flags);
      decodePhoenixVen07MessagesMatched++;
      records.push({
        id: `decode-phoenix/ven07.json/msg/${msg.name}`,
        section: 'decodePhoenix',
        resolvedInstructions: resolved,
        actions: result.actions,
        flags: result.flags,
        descriptions,
      });
    }
  }

  // 3. Committed F-03 squads/message.json stored-message vectors (5 cases x 2 encodings = 10 cases)
  const squadsManifest = await verifyManifest(repoRoot, 'packages/vectors/out/squads', inputs);
  {
    const relPath = 'packages/vectors/out/squads/message.json';
    const doc = await readVerifiedJson(repoRoot, relPath, inputs) as {
      cases: Array<{
        name: string;
        input: { lookupTables: LookupTableSpec[] };
        expected: {
          storedBorshHex: string;
          compactHex: string;
          resolvedInstructions: Array<{ programId: string; accounts: Ix['keys']; dataHex: string }>;
        };
      }>;
    };
    const expectedEntry = squadsManifest['message.json'];
    if (!expectedEntry || inputs[relPath] !== expectedEntry.sha256) {
      throw new Error(`Manifest hash mismatch for ${relPath}`);
    }
    for (const c of doc.cases) {
      const tables = toLookupTables(c.input.lookupTables);
      const expectedResolved: Ix[] = c.expected.resolvedInstructions.map(ix => ({
        programId: ix.programId,
        keys: ix.accounts,
        dataB64: Buffer.from(ix.dataHex, 'hex').toString('base64'),
      }));
      for (const encoding of ['borsh', 'compact'] as const) {
        const hex = encoding === 'borsh' ? c.expected.storedBorshHex : c.expected.compactHex;
        const bytes = new Uint8Array(Buffer.from(hex, 'hex'));
        const resolved = decompileStoredMessage(bytes, { encoding, lookupTables: tables });
        const resDiffs = diffJson(expectedResolved, resolved);
        if (resDiffs.length > 0) {
          throw new Error(`squads/message.json/${c.name}/${encoding} resolved mismatch: ${canonicalJson(resDiffs[0])}`);
        }
        const decoded = decodeInstructions(resolved, {}, registry);
        const descriptions = validateAndDescribe(decoded.actions, decoded.flags);
        squadsMessagesMatched++;
        records.push({
          id: `squads/message.json/${c.name}/${encoding}`,
          section: 'squadsMessages',
          resolvedInstructions: resolved,
          actions: decoded.actions,
          flags: decoded.flags,
          descriptions,
        });
      }
    }
  }

  // 4. Generated Squads stored messages (500 baseline + 50 FIX-DIV divergence-closure cases = 550)
  const corpus = await readVerifiedJson(repoRoot, corpusRelPath, inputs) as GeneratedCorpus;
  if (corpus.format !== 'opensquadron-diff-corpus-v1' || corpus.cases.length !== 550 || corpus.count !== 550) {
    throw new Error(`Invalid generated corpus at ${corpusRelPath}: expected 550 cases`);
  }
  for (const c of corpus.cases) {
    const bytes = new Uint8Array(Buffer.from(c.messageHex, 'hex'));
    const tables = toLookupTables(c.lookupTables);
    if (c.expectDecompileError) {
      let rejected = false;
      try {
        decompileStoredMessage(bytes, { encoding: c.encoding, lookupTables: tables });
      } catch {
        rejected = true;
      }
      if (!rejected) {
        throw new Error(`Expected decompileStoredMessage to reject ${c.id}`);
      }
      records.push({
        id: c.id,
        section: 'generatedMessages',
        decompileRejected: true,
        actions: [],
        flags: [],
        descriptions: [],
      });
      continue;
    }
    const resolved = decompileStoredMessage(bytes, { encoding: c.encoding, lookupTables: tables });
    const decoded = decodeInstructions(resolved, toDecodeContext(c.context), registry);
    const descriptions = validateAndDescribe(decoded.actions, decoded.flags);
    records.push({
      id: c.id,
      section: 'generatedMessages',
      resolvedInstructions: resolved,
      actions: decoded.actions,
      flags: decoded.flags,
      descriptions,
    });
  }

  // Build deterministic section + overall hashes and stats
  const sectionBuckets: Record<DiffCaseRecord['section'], DiffCaseRecord[]> = {
    decodeCore: [],
    decodeJupiter: [],
    decodePercolator: [],
    decodePhoenix: [],
    squadsMessages: [],
    generatedMessages: [],
  };
  let totalInstructions = 0;
  let totalActions = 0;
  let totalFlags = 0;
  let unknownActions = 0;
  const actionKindCounts: Record<string, number> = {};
  const flagCodeCounts: Record<string, number> = {};

  for (const rec of records) {
    sectionBuckets[rec.section].push(rec);
    totalInstructions += rec.decompileRejected
      ? 0
      : (instructionCountsByCase.get(rec.id) ?? (rec.resolvedInstructions ? rec.resolvedInstructions.length : 1));
    totalActions += rec.actions.length;
    totalFlags += rec.flags.length;
    for (const a of rec.actions) {
      actionKindCounts[a.kind] = (actionKindCounts[a.kind] ?? 0) + 1;
      if (a.kind === 'unknown') unknownActions++;
    }
    for (const f of rec.flags) {
      flagCodeCounts[f.code] = (flagCodeCounts[f.code] ?? 0) + 1;
    }
  }

  const summarize = (list: DiffCaseRecord[]): DiffSectionSummary => {
    const caseHashes: Record<string, string> = {};
    for (const rec of list) {
      caseHashes[rec.id] = sha256Hex(canonicalJson(rec));
    }
    return {
      count: list.length,
      sha256: sha256Hex(canonicalJson(list)),
      caseHashes,
    };
  };

  const sections = {
    decodeCore: summarize(sectionBuckets.decodeCore),
    decodeJupiter: summarize(sectionBuckets.decodeJupiter),
    decodePercolator: summarize(sectionBuckets.decodePercolator),
    decodePhoenix: summarize(sectionBuckets.decodePhoenix),
    squadsMessages: summarize(sectionBuckets.squadsMessages),
    generatedMessages: summarize(sectionBuckets.generatedMessages),
  };

  const overallSha256 = sha256Hex(canonicalJson(records));
  const sortedInputs = Object.fromEntries(Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b)));
  const sortedKinds = Object.fromEntries(Object.entries(actionKindCounts).sort(([a], [b]) => a.localeCompare(b)));
  const sortedFlags = Object.fromEntries(Object.entries(flagCodeCounts).sort(([a], [b]) => a.localeCompare(b)));

  const manifest: DiffHashManifest = {
    format: 'opensquadron-diff-hashes-v1',
    runtime: 'typescript',
    totalCases: records.length,
    overallSha256,
    inputs: sortedInputs,
    sections,
    stats: {
      totalInstructions,
      totalActions,
      totalFlags,
      actionKindCounts: sortedKinds,
      flagCodeCounts: sortedFlags,
      unknownActions,
    },
  };

  return {
    manifest,
    records,
    vectorExpectationChecks: {
      decodeCoreMatched,
      decodeJupiterMatched,
      decodePercolatorMatched,
      decodePercolatorVen04Matched,
      decodePercolatorMessagesMatched,
      decodePhoenixSingleMatched,
      decodePhoenixSequenceMatched,
      decodePhoenixVen07Matched,
      decodePhoenixVen07MessagesMatched,
      squadsMessagesMatched,
    },
  };
}

export interface HashComparisonResult {
  equal: boolean;
  overallMatch: boolean;
  tsOverallSha256: string;
  kotlinOverallSha256: string;
  sectionMismatches: Array<{ section: string; tsSha256: string; kotlinSha256: string }>;
  caseMismatches: Array<{ id: string; section: string; tsSha256: string; kotlinSha256: string }>;
}

export function compareHashManifests(
  ts: DiffHashManifest,
  kotlin: Pick<DiffHashManifest, 'overallSha256' | 'sections'>,
): HashComparisonResult {
  const sectionMismatches: HashComparisonResult['sectionMismatches'] = [];
  const caseMismatches: HashComparisonResult['caseMismatches'] = [];
  const sectionNames = ['decodeCore', 'decodeJupiter', 'decodePercolator', 'decodePhoenix', 'squadsMessages', 'generatedMessages'] as const;

  for (const section of sectionNames) {
    const tsSec = ts.sections[section];
    const ktSec = kotlin.sections[section];
    if (!ktSec || tsSec.sha256 !== ktSec.sha256) {
      sectionMismatches.push({
        section,
        tsSha256: tsSec.sha256,
        kotlinSha256: ktSec?.sha256 ?? '<missing>',
      });
    }
    const ids = [...new Set([
      ...Object.keys(tsSec.caseHashes),
      ...Object.keys(ktSec?.caseHashes ?? {}),
    ])].sort();
    for (const id of ids) {
      const a = tsSec.caseHashes[id] ?? '<missing>';
      const b = ktSec?.caseHashes[id] ?? '<missing>';
      if (a !== b) caseMismatches.push({ id, section, tsSha256: a, kotlinSha256: b });
    }
  }
  const overallMatch = ts.overallSha256 === kotlin.overallSha256;
  return {
    equal: overallMatch && sectionMismatches.length === 0 && caseMismatches.length === 0,
    overallMatch,
    tsOverallSha256: ts.overallSha256,
    kotlinOverallSha256: kotlin.overallSha256,
    sectionMismatches,
    caseMismatches,
  };
}

export interface FullComparisonResult {
  equal: boolean;
  differences: Array<{ id: string; diffs: JsonDifference[] }>;
}

export function compareFullOutputs(
  tsRecords: readonly DiffCaseRecord[],
  kotlinRecords: readonly DiffCaseRecord[],
): FullComparisonResult {
  const ktById = new Map(kotlinRecords.map(r => [r.id, r]));
  const tsById = new Map(tsRecords.map(r => [r.id, r]));
  const ids = [...new Set([...tsById.keys(), ...ktById.keys()])].sort();
  const differences: FullComparisonResult['differences'] = [];
  for (const id of ids) {
    const a = tsById.get(id);
    const b = ktById.get(id);
    if (!a || !b) {
      differences.push({
        id,
        diffs: [{ path: '$', expected: a ? 'present' : '<missing>', actual: b ? 'present' : '<missing>' }],
      });
      continue;
    }
    const diffs = diffJson(a, b);
    if (diffs.length > 0) differences.push({ id, diffs });
  }
  return { equal: differences.length === 0, differences };
}

export interface ParsedKotlinGateDigest {
  cases: number;
  overallSha256: string;
  decodeCore: string;
  decodeJupiter: string;
  decodePercolator: string;
  decodePhoenix: string;
  squadsMessages: string;
  generatedMessages: string;
  mismatches: number;
}

/** Parses the single marker line emitted by DifferentialDecodeTest.kt inside the Android gate log. */
export function parseKotlinGateDigest(logText: string): ParsedKotlinGateDigest | null {
  const match = logText.match(
    /^QA02-KOTLIN-DIFF cases=(\d+) overallSha256=([0-9a-f]{64}) decodeCore=([0-9a-f]{64}) decodeJupiter=([0-9a-f]{64}) decodePercolator=([0-9a-f]{64}) decodePhoenix=([0-9a-f]{64}) squadsMessages=([0-9a-f]{64}) generatedMessages=([0-9a-f]{64}) mismatches=(\d+)$/m,
  );
  if (!match) return null;
  return {
    cases: Number(match[1]),
    overallSha256: match[2]!,
    decodeCore: match[3]!,
    decodeJupiter: match[4]!,
    decodePercolator: match[5]!,
    decodePhoenix: match[6]!,
    squadsMessages: match[7]!,
    generatedMessages: match[8]!,
    mismatches: Number(match[9]),
  };
}
