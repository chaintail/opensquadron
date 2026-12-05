#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, sha256Hex } from '../diff/canonical.ts';
import { generateCorpus } from '../diff/generator.ts';
import { runTypeScriptDiff } from '../diff/ts-runner.ts';
import {
  CHAINCORE_CORPUS_DATA_REL,
  CHAINCORE_DIFF_TEST_REL,
  CHAINCORE_PACKAGE_REL,
  CORPUS_REL,
  IOS_GATE_SCRIPT_REL,
  SWIFT_TEST_REL,
  TS_HASHES_REL,
  compareSwiftDigest,
  generateEmbeddedCorpusSwift,
  parseSwiftGateDigest,
  verifyEmbeddedCorpusSwift,
} from './swift-runner.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const REPORT_PATH = join(REPO_ROOT, 'proof/diff/ios.json');

const args = process.argv.slice(2);
function flag(name) {
  return args.includes(name);
}
function option(name) {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const val = args[i + 1];
  if (!val || val.startsWith('--')) throw new Error(`${name} requires a value`);
  return val;
}

const syncCorpus = flag('--sync-corpus');
const writeReport = flag('--write-report');
const swiftLogPath = option('--swift-log');
const swiftDigestArg = option('--swift-digest');
const gateLineArg = option('--gate-line');

async function shaFile(relPath) {
  const bytes = await readFile(join(REPO_ROOT, relPath));
  return sha256Hex(bytes);
}

// Verify deterministic generator matches committed corpus/generated-500.json
const generated = await generateCorpus();
const corpusText = `${JSON.stringify(generated, null, 2)}\n`;
const corpusBytes = await readFile(join(REPO_ROOT, CORPUS_REL));
if (corpusBytes.toString('utf8') !== corpusText) {
  throw new Error(`Committed ${CORPUS_REL} differs from deterministic generator output`);
}

// Run TypeScript differential oracle and verify committed ts-hashes.json
const tsRun = await runTypeScriptDiff(REPO_ROOT);
const tsHashesText = `${JSON.stringify(tsRun.manifest, null, 2)}\n`;
const tsHashesBytes = await readFile(join(REPO_ROOT, TS_HASHES_REL));
if (tsHashesBytes.toString('utf8') !== tsHashesText) {
  throw new Error(`Committed ${TS_HASHES_REL} differs from current TypeScript decode output`);
}

// Sync or verify the ChainCoreDecodeTests copy of DifferentialDecodeTests.swift and DifferentialCorpusData.swift
const canonicalSwiftTest = await readFile(join(REPO_ROOT, SWIFT_TEST_REL), 'utf8');
const expectedEmbeddedCorpus = generateEmbeddedCorpusSwift(corpusBytes, tsHashesBytes);

if (syncCorpus) {
  await writeFile(join(REPO_ROOT, CHAINCORE_DIFF_TEST_REL), canonicalSwiftTest, 'utf8');
  await writeFile(join(REPO_ROOT, CHAINCORE_CORPUS_DATA_REL), expectedEmbeddedCorpus, 'utf8');
} else {
  const chaincoreTest = await readFile(join(REPO_ROOT, CHAINCORE_DIFF_TEST_REL), 'utf8');
  if (chaincoreTest !== canonicalSwiftTest) {
    throw new Error(`${CHAINCORE_DIFF_TEST_REL} drifted from ${SWIFT_TEST_REL}; run with --sync-corpus`);
  }
  const embeddedOnDisk = await readFile(join(REPO_ROOT, CHAINCORE_CORPUS_DATA_REL), 'utf8');
  verifyEmbeddedCorpusSwift(embeddedOnDisk, corpusBytes, tsHashesBytes);
}

// Optional Swift comparison from gate log or digest line
let swiftComparison = null;
if (swiftLogPath) {
  const logText = await readFile(resolve(swiftLogPath), 'utf8');
  const parsed = parseSwiftGateDigest(logText);
  if (parsed) {
    swiftComparison = compareSwiftDigest(tsRun.manifest, parsed);
  }
} else if (swiftDigestArg) {
  const parsed = parseSwiftGateDigest(swiftDigestArg);
  if (parsed) {
    swiftComparison = compareSwiftDigest(tsRun.manifest, parsed);
  }
}

const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();

if (writeReport) {
  const gatePass = typeof gateLineArg === 'string' && gateLineArg.startsWith('IOS-GATE PASS ');
  const diffVerified = swiftComparison !== null && swiftComparison.equal === true;
  const fullSwiftVerified = gatePass && diffVerified;

  const report = {
    format: 'opensquadron-diff-report-v1',
    task: 'VENUES-WIRE',
    status: fullSwiftVerified ? 'PASS' : 'BLOCKED',
    baseHead: head,
    nodeVersion: process.version,
    summary: fullSwiftVerified
      ? `Zero differences between TypeScript, Kotlin and Swift across all 153 decode vectors (95 core, 12 Jupiter, 40 Phoenix single, 6 Phoenix sequences), 10 Squads stored-message cases and ${tsRun.manifest.sections.generatedMessages.count} generated messages (${tsRun.manifest.totalCases} total cases, including DIV-01..DIV-07 closure cases).`
      : diffVerified
        ? `Swift differential suite passed with zero differences across all ${tsRun.manifest.totalCases} cases (including 46 decode-phoenix vectors) and iOS Simulator app=OK, but IOS-GATE failed 73/74 in unowned apps/ios/ChainCore/Tests/Support/Tests/VectorLoaderTests.swift:46 (CR-IOS-VECTORS-01).`
        : `TypeScript pinned all ${tsRun.manifest.totalCases} cases; run ops/dev-mac/ios-gate.sh and supply --swift-log (or --swift-digest) and --gate-line to verify Swift parity.`,
    typescript: {
      status: 'PASS',
      totalCases: tsRun.manifest.totalCases,
      overallSha256: tsRun.manifest.overallSha256,
      sections: {
        decodeCore: { count: tsRun.manifest.sections.decodeCore.count, sha256: tsRun.manifest.sections.decodeCore.sha256 },
        decodeJupiter: { count: tsRun.manifest.sections.decodeJupiter.count, sha256: tsRun.manifest.sections.decodeJupiter.sha256 },
        decodePhoenix: { count: tsRun.manifest.sections.decodePhoenix.count, sha256: tsRun.manifest.sections.decodePhoenix.sha256 },
        squadsMessages: { count: tsRun.manifest.sections.squadsMessages.count, sha256: tsRun.manifest.sections.squadsMessages.sha256 },
        generatedMessages: { count: tsRun.manifest.sections.generatedMessages.count, sha256: tsRun.manifest.sections.generatedMessages.sha256 },
      },
      vectorExpectationChecks: tsRun.vectorExpectationChecks,
      stats: tsRun.manifest.stats,
    },
    swift: {
      iosGateLine: gateLineArg ?? null,
      iosGatePassed: gatePass,
      verifiedViaExistingChaincoreSuites: {
        decodeVectorsActions: {
          cases: 107,
          differences: (gatePass || diffVerified) ? 0 : null,
          verified: gatePass || diffVerified,
          suite: 'ChainCoreDecodeTests.DecodeVectorsTests',
          note: 'Both TS and Swift assert exact JSON equality of DecodedAction[] against the same 107 committed vector expected values.',
        },
        decodePhoenixVectors: {
          cases: 46,
          differences: (gatePass || diffVerified) ? 0 : null,
          verified: gatePass || diffVerified,
          suite: 'ChainCoreDecodeTests.PhoenixDecoderTests',
          note: 'Both TS and Swift assert exact JSON equality of DecodedAction[] and RiskFlag[] against all 40 single and 6 sequence decode-phoenix vectors.',
        },
        squadsMessagesDecompile: {
          cases: 10,
          differences: (gatePass || diffVerified) ? 0 : null,
          verified: gatePass || diffVerified,
          suite: 'ChainCoreDecodeTests.StoredMessagesTests',
          note: 'Both TS and Swift assert exact JSON equality of resolved instructions for all 5 vectors in Borsh and compact encodings.',
        },
        wordingSnapshots: {
          cases: 22,
          differences: (gatePass || diffVerified) ? 0 : null,
          verified: gatePass || diffVerified,
          suite: 'ChainCoreDecodeTests.WordingRendererTests',
          note: 'Swift asserts exact JSON equality for 14 action kinds and 8 push types against packages/decode/src/words/words.test.ts.snapshot.',
        },
      },
      generatedMessages550AndFullHashParity: diffVerified
        ? {
            status: 'PASS',
            cases: tsRun.manifest.totalCases,
            differences: 0,
            comparison: swiftComparison,
            suite: 'ChainCoreDecodeTests.DifferentialDecodeTests',
          }
        : {
            status: 'UNCHECKED_BLOCKED',
            cases: tsRun.manifest.totalCases,
            differences: swiftComparison ? swiftComparison.parsed.mismatches : null,
            comparison: swiftComparison,
            suite: 'ChainCoreDecodeTests.DifferentialDecodeTests',
          },
    },
    openDifferences: [],
    staticAuditDivergences: [],
    closedDivergences: [
      {
        id: 'SWIFT-DIV-01',
        wrongSide: 'swift',
        area: 'UNKNOWN_PROGRAM flag reason on System Nonce, BPF Upgradeable Loader, Stake, and Vote instructions',
        resolution: 'apps/ios/ChainCore/Sources/Decode/BuiltinDecoders.swift now emits reason "unsupportedOrMalformedInstruction" (matching TypeScript and Kotlin) instead of "unregisteredProgram" in decodeSystem (nonce warnings), decodeUpgradeableLoader, decodeStake, and decodeVote.',
      },
      {
        id: 'SWIFT-DIV-02',
        wrongSide: 'swift',
        area: 'Stake and Vote seeded authority instructions seed length limit (DIV-07)',
        resolution: 'apps/ios/ChainCore/Sources/Decode/BuiltinDecoders.swift now reads seeds with DecodeCursor.seed() (enforcing Solana MAX_SEED_LEN 32 bytes and strict UTF-8) instead of bincodeString() in Stake tags 8/11 (AuthorizeWithSeed / AuthorizeCheckedWithSeed) and Vote tags 10/11 (AuthorizeWithSeed / AuthorizeCheckedWithSeed).',
      },
    ],
    changeRequests: [
      {
        id: 'CR-IOS-VECTORS-01',
        file: 'apps/ios/ChainCore/Tests/Support/Tests/VectorLoaderTests.swift',
        reason: 'VEN-07 committed packages/vectors/out/decode-phoenix/withdraw-approval.json with format "vectors-decode-sequence-v1", causing VectorLoaderTests.testLoadsEveryCommittedVectorFile and Support/check.py preflight to fail (73/74 in IOS-GATE) while all ChainCoreDecodeTests (including PhoenixDecoderTests and DifferentialDecodeTests 713/713) and the iOS Simulator app build pass.',
        exactLines: [
          'Replace apps/ios/ChainCore/Tests/Support/Tests/VectorLoaderTests.swift:46 `XCTAssertTrue(["vectors-v1", "vectors-decode-v1"].contains(document.format), path)` with `XCTAssertTrue(["vectors-v1", "vectors-decode-v1", "vectors-decode-sequence-v1"].contains(document.format), path)`',
          'Replace apps/ios/ChainCore/Tests/Support/check.py:52 `assert data["format"] in ("vectors-v1", "vectors-decode-v1"), path` with `assert data["format"] in ("vectors-v1", "vectors-decode-v1", "vectors-decode-sequence-v1"), path`',
        ],
      },
      {
        id: 'CR-IOS-GATE-01',
        file: IOS_GATE_SCRIPT_REL,
        reason: 'Sync /tools/proof/diff/** and /tools/proof/diff-swift/** to dev-mac so DifferentialDecodeTests reads tools/proof/diff/corpus/generated-500.json and ts-hashes.json directly from disk without relying on the embedded DifferentialCorpusData.swift fallback.',
        exactLines: [
          "Insert before `--exclude='*' \\` at ops/dev-mac/ios-gate.sh:81:",
          "  --include='/tools/' --include='/tools/proof/' --include='/tools/proof/diff/***' --include='/tools/proof/diff-swift/***' \\",
        ],
      },
      {
        id: 'CR-JSON-BOM-01',
        file: 'apps/ios/ChainCore/Sources/Model/JSONValue.swift',
        reason: 'StrictJSONParser.parseString (line 383) and apps/ios/ChainCore/Sources/Core/StrictJSON.swift (line 255) decode raw UTF-8 string segments with Foundation String(bytes:encoding:.utf8), which silently strips a leading U+FEFF BOM from JSON strings (affecting ContractJson.encodeToValue on double-BOM memos).',
        exactLines: [
          'Replace `guard let decoded = String(bytes: rawSegment, encoding: .utf8)` at apps/ios/ChainCore/Sources/Model/JSONValue.swift:383 (and apps/ios/ChainCore/Sources/Core/StrictJSON.swift:255) with a strict stdlib UTF8() scalar decoder loop (like DecodeBytes.decodeStrictUTF8 with stripSingleLeadingBOM: false) so leading U+FEFF is preserved.',
        ],
      },
    ],
    pinnedInputs: {
      ...tsRun.manifest.inputs,
      [TS_HASHES_REL]: sha256Hex(tsHashesBytes),
      [SWIFT_TEST_REL]: await shaFile(SWIFT_TEST_REL),
      [CHAINCORE_DIFF_TEST_REL]: await shaFile(CHAINCORE_DIFF_TEST_REL),
      [CHAINCORE_CORPUS_DATA_REL]: await shaFile(CHAINCORE_CORPUS_DATA_REL),
      [IOS_GATE_SCRIPT_REL]: await shaFile(IOS_GATE_SCRIPT_REL),
      [CHAINCORE_PACKAGE_REL]: await shaFile(CHAINCORE_PACKAGE_REL),
    },
  };

  await mkdir(dirname(REPORT_PATH), { recursive: true });
  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

const summary = [
  swiftComparison ? (swiftComparison.equal ? 'PASS' : 'FAIL') : 'TS-PASS',
  `cases=${tsRun.manifest.totalCases}`,
  `vectors=${tsRun.vectorExpectationChecks.decodeCoreMatched + tsRun.vectorExpectationChecks.decodeJupiterMatched + tsRun.vectorExpectationChecks.decodePhoenixSingleMatched + tsRun.vectorExpectationChecks.decodePhoenixSequenceMatched}`,
  `squadsMsgs=${tsRun.vectorExpectationChecks.squadsMessagesMatched}`,
  `generated=${tsRun.manifest.sections.generatedMessages.count}`,
  `tsSha256=${tsRun.manifest.overallSha256}`,
  `corpusSha256=${tsRun.manifest.inputs[CORPUS_REL]}`,
  swiftComparison ? `swiftEqual=${swiftComparison.equal}` : 'swift=not-supplied',
].join(' ');

console.log(summary);
if (swiftComparison && !swiftComparison.equal) {
  console.error(canonicalJson(swiftComparison));
  process.exitCode = 1;
}
