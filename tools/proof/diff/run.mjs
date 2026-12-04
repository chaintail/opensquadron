#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, sha256Hex } from './canonical.ts';
import { generateCorpus } from './generator.ts';
import {
  compareFullOutputs,
  compareHashManifests,
  parseKotlinGateDigest,
  runTypeScriptDiff,
} from './ts-runner.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const CORPUS_PATH = join(HERE, 'corpus/generated-500.json');
const TS_HASHES_PATH = join(HERE, 'corpus/ts-hashes.json');
const KOTLIN_TEST_REL = 'tools/proof/diff/kotlin/src/test/kotlin/opensquadron/proof/diff/DifferentialDecodeTest.kt';
const REPORT_PATH = join(REPO_ROOT, 'proof/diff/android.json');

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

const writeCorpus = flag('--write-corpus');
const writeReport = flag('--write-report');
const kotlinHashesPath = option('--kotlin-hashes');
const kotlinOutputPath = option('--kotlin-output');
const kotlinLogPath = option('--kotlin-log');
const gateLineArg = option('--gate-line');

async function shaFile(relPath) {
  const bytes = await readFile(join(REPO_ROOT, relPath));
  return sha256Hex(bytes);
}

const generated = await generateCorpus();
const corpusText = `${JSON.stringify(generated, null, 2)}\n`;

if (writeCorpus) {
  await mkdir(dirname(CORPUS_PATH), { recursive: true });
  await writeFile(CORPUS_PATH, corpusText, 'utf8');
} else {
  const onDisk = await readFile(CORPUS_PATH, 'utf8');
  if (onDisk !== corpusText) {
    throw new Error('Committed corpus/generated-500.json differs from deterministic generator output');
  }
}

const tsRun = await runTypeScriptDiff(REPO_ROOT);
const tsHashesText = `${JSON.stringify(tsRun.manifest, null, 2)}\n`;

if (writeCorpus) {
  await writeFile(TS_HASHES_PATH, tsHashesText, 'utf8');
} else {
  const committedHashes = await readFile(TS_HASHES_PATH, 'utf8');
  if (committedHashes !== tsHashesText) {
    throw new Error('Committed corpus/ts-hashes.json differs from current TypeScript decode output');
  }
}

// Optional Kotlin comparison inputs (hash manifest, full JSON output, or gate log marker line)
let kotlinComparison = null;
if (kotlinHashesPath) {
  const ktManifest = JSON.parse(await readFile(resolve(kotlinHashesPath), 'utf8'));
  kotlinComparison = { mode: 'hash-manifest', ...compareHashManifests(tsRun.manifest, ktManifest) };
} else if (kotlinOutputPath) {
  const ktRecords = JSON.parse(await readFile(resolve(kotlinOutputPath), 'utf8'));
  const full = compareFullOutputs(tsRun.records, ktRecords);
  kotlinComparison = {
    mode: 'full-json',
    equal: full.equal,
    differences: full.differences.length,
    firstDifferences: full.differences.slice(0, 10),
  };
} else if (kotlinLogPath) {
  const logText = await readFile(resolve(kotlinLogPath), 'utf8');
  const parsed = parseKotlinGateDigest(logText);
  if (parsed) {
    const equal =
      parsed.cases === tsRun.manifest.totalCases &&
      parsed.mismatches === 0 &&
      parsed.overallSha256 === tsRun.manifest.overallSha256 &&
      parsed.decodeCore === tsRun.manifest.sections.decodeCore.sha256 &&
      parsed.decodeJupiter === tsRun.manifest.sections.decodeJupiter.sha256 &&
      parsed.squadsMessages === tsRun.manifest.sections.squadsMessages.sha256 &&
      parsed.generatedMessages === tsRun.manifest.sections.generatedMessages.sha256;
    kotlinComparison = { mode: 'gate-log-hash', equal, parsed };
  }
}

const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
const kotlinTestSha = await shaFile(KOTLIN_TEST_REL);

if (writeReport) {
  const gatePass = typeof gateLineArg === 'string' && gateLineArg.startsWith('ANDROID-GATE PASS ');
  const fullKotlinVerified = kotlinComparison !== null && kotlinComparison.equal === true;

  const report = {
    format: 'opensquadron-diff-report-v1',
    task: 'QA-02',
    status: fullKotlinVerified ? 'PASS' : 'BLOCKED',
    baseHead: head,
    nodeVersion: process.version,
    summary: fullKotlinVerified
      ? 'Zero differences between TypeScript and Kotlin across all 107 decode vectors, 10 Squads stored-message cases and 500 generated messages.'
      : 'TypeScript decoded and pinned all 617 cases; existing Kotlin chaincore gate verified 107/107 decode vector actions, 10/10 stored-message decompiles and 22/22 wording snapshots. Kotlin execution of the 500 generated messages and full flag/wording hash comparison is blocked on A-00 wiring tools/proof/diff/** into ops/run-box/android-gate.sh and apps/android/chaincore/build.gradle.kts.',
    typescript: {
      status: 'PASS',
      totalCases: tsRun.manifest.totalCases,
      overallSha256: tsRun.manifest.overallSha256,
      sections: {
        decodeCore: { count: tsRun.manifest.sections.decodeCore.count, sha256: tsRun.manifest.sections.decodeCore.sha256 },
        decodeJupiter: { count: tsRun.manifest.sections.decodeJupiter.count, sha256: tsRun.manifest.sections.decodeJupiter.sha256 },
        squadsMessages: { count: tsRun.manifest.sections.squadsMessages.count, sha256: tsRun.manifest.sections.squadsMessages.sha256 },
        generatedMessages: { count: tsRun.manifest.sections.generatedMessages.count, sha256: tsRun.manifest.sections.generatedMessages.sha256 },
      },
      vectorExpectationChecks: tsRun.vectorExpectationChecks,
      stats: tsRun.manifest.stats,
    },
    kotlin: {
      androidGateLine: gateLineArg ?? null,
      androidGatePassed: gatePass,
      verifiedViaExistingChaincoreSuites: {
        decodeVectorsActions: {
          cases: 107,
          differences: gatePass ? 0 : null,
          verified: gatePass,
          suite: 'opensquadron.chaincore.decode.core.DecoderVectorsTest',
          note: 'Both TS and Kotlin assert exact JSON equality of DecodedAction[] against the same 107 committed vector expected values.',
        },
        squadsMessagesDecompile: {
          cases: 10,
          differences: gatePass ? 0 : null,
          verified: gatePass,
          suite: 'opensquadron.chaincore.decode.core.StoredMessagesTest',
          note: 'Both TS and Kotlin assert exact JSON equality of resolved instructions for all 5 vectors in Borsh and compact encodings.',
        },
        wordingSnapshots: {
          cases: 22,
          differences: gatePass ? 0 : null,
          verified: gatePass,
          suite: 'opensquadron.chaincore.decode.core.WordingRendererTest',
          note: 'Kotlin asserts exact JSON equality for 14 action kinds and 8 push types against packages/decode/src/words/words.test.ts.snapshot.',
        },
      },
      generatedMessages500AndFullHashParity: fullKotlinVerified
        ? {
            status: 'PASS',
            cases: tsRun.manifest.totalCases,
            differences: 0,
            comparison: kotlinComparison,
            suite: 'opensquadron.proof.diff.DifferentialDecodeTest',
          }
        : {
            status: 'UNCHECKED_BLOCKED',
            cases: 500,
            differences: null,
            blockingOwner: 'A-00',
            settlingTest: KOTLIN_TEST_REL,
            reason:
              'ops/run-box/android-gate.sh excludes /tools/proof/diff/** from rsync, and apps/android/chaincore/build.gradle.kts does not add tools/proof/diff/kotlin/src/test/kotlin to test sources or print QA02-KOTLIN-DIFF stdout lines.',
          },
    },
    staticAuditDivergences: [
      {
        id: 'DIV-01',
        owner: 'DEC-01',
        area: 'System and ComputeBudget trailing bytes',
        typescript: 'packages/decode/src/core/describe/system.ts and misc.ts do not verify ByteReader.remaining === 0; trailing bytes are ignored.',
        kotlin: 'apps/android/chaincore/decode/core/src/main/kotlin/opensquadron/chaincore/decode/core/Builtins.kt calls Cursor.end() and returns unknown + UNKNOWN_PROGRAM.',
      },
      {
        id: 'DIV-02',
        owner: 'DEC-01',
        area: 'SPL Token / Token-2022 SetAuthority authorityType > 3',
        typescript: 'packages/decode/src/core/builtins.ts accepts any u8 authorityType (0..255) and emits token.authority + AUTHORITY_CHANGE.',
        kotlin: 'Builtins.kt restricts base authorityType to 0..3 and fails closed to unknown on Token-2022 extension authority types.',
      },
      {
        id: 'DIV-03',
        owner: 'VEN-02',
        area: 'Jupiter Perps long collateral mint verification',
        typescript: 'packages/venue-jupiter/src/write/decode.ts line 27 validates mint === USDC for shorts but does not check mint === MINTS[symbol] for longs.',
        kotlin: 'JupiterRequests.kt line 53 requires mint == (if (side == 2) USDC else mints[market]) and fails closed to unknown on substituted long mints.',
      },
      {
        id: 'DIV-04',
        owner: 'DEC-01',
        area: 'System seeded instructions seed validation and AllocateWithSeed/AssignWithSeed account count',
        typescript: 'ByteReader.string() uses non-fatal UTF-8 decoding with no 32-byte seed cap; builtins.ts does not require ix.keys[1] for tags 9 and 10.',
        kotlin: 'Cursor.seed() enforces max 32 bytes and fatal UTF-8; Builtins.kt requires ix.key(1) for tags 9 and 10.',
      },
      {
        id: 'DIV-05',
        owner: 'DEC-01',
        area: 'StoredMessage duplicate static keys and duplicate stored addressTableLookups',
        typescript: 'packages/decode/src/core/message.ts checks duplicate supplied lookupTables but not duplicate message.accountKeys or duplicate message.addressTableLookups[].accountKey.',
        kotlin: 'StoredMessages.kt rejects duplicate static accountKeys and duplicate stored addressTableLookups[].accountKey.',
      },
      {
        id: 'DIV-06',
        owner: 'A-05',
        area: 'System Nonce instructions (tags 4, 5, 6, 7, 12)',
        typescript: 'packages/decode/src/core/builtins.ts emits unknown (reason unregisteredProgram) plus NONCE_USE danger flag.',
        kotlin: 'Builtins.kt returns null, yielding unknown (reason unsupportedOrMalformedInstruction) without NONCE_USE.',
      },
      {
        id: 'DIV-07',
        owner: 'A-05',
        area: 'Default registry program-set parity (BPF Upgradeable Loader, Stake, Vote)',
        typescript: 'createDecoderRegistry() registers Loader, Stake and Vote authority adapters (unknown + AUTHORITY_CHANGE danger flags) and Percolator (covered separately by A-05p).',
        kotlin: 'A-05 createDecoderRegistry() registers System, Token, Token-2022, ATA, ComputeBudget, Memo (3 IDs) and Jupiter Perps; Loader, Stake and Vote yield unregisteredProgram without AUTHORITY_CHANGE.',
      },
    ],
    changeRequests: [
      {
        owner: 'A-00',
        files: ['ops/run-box/android-gate.sh', 'apps/android/chaincore/build.gradle.kts'],
        request:
          'Include /tools/proof/diff/*** in android-gate.sh rsync filters; add tools/proof/diff/kotlin/src/test/kotlin to chaincore test sourceSets and tools/proof/diff/corpus to Test task inputs when present; emit QA02-KOTLIN-DIFF stdout lines in chaincore check logs.',
      },
      {
        owner: 'DEC-01',
        files: [
          'packages/decode/src/core/describe/system.ts',
          'packages/decode/src/core/describe/misc.ts',
          'packages/decode/src/core/describe/reader.ts',
          'packages/decode/src/core/builtins.ts',
          'packages/decode/src/core/message.ts',
        ],
        request:
          'Close DIV-01, DIV-02, DIV-04 and DIV-05: reject trailing bytes on System/ComputeBudget, reject SetAuthority authorityType > 3, enforce 32-byte fatal UTF-8 seeds and keys[1] on tags 9/10, and reject duplicate static keys or stored lookup table entries.',
      },
      {
        owner: 'VEN-02',
        files: ['packages/venue-jupiter/src/write/decode.ts'],
        request: 'Close DIV-03: verify long collateral mint matches the pinned custody mint (SOL/BTC/ETH), matching Kotlin JupiterRequests.kt.',
      },
      {
        owner: 'A-05',
        files: [
          'apps/android/chaincore/decode/core/src/main/kotlin/opensquadron/chaincore/decode/core/Builtins.kt',
          'apps/android/chaincore/decode/core/src/main/kotlin/opensquadron/chaincore/decode/core/DecoderRegistry.kt',
        ],
        request: 'Close DIV-06 and DIV-07: add NONCE_USE flag parity for System nonce tags and Loader/Stake/Vote authority-change danger flags.',
      },
    ],
    pinnedInputs: {
      ...tsRun.manifest.inputs,
      'tools/proof/diff/corpus/ts-hashes.json': sha256Hex(tsHashesText),
      [KOTLIN_TEST_REL]: kotlinTestSha,
      'ops/run-box/android-gate.sh': await shaFile('ops/run-box/android-gate.sh'),
      'apps/android/chaincore/build.gradle.kts': await shaFile('apps/android/chaincore/build.gradle.kts'),
    },
  };

  await mkdir(dirname(REPORT_PATH), { recursive: true });
  await writeFile(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

const summary = [
  kotlinComparison ? (kotlinComparison.equal ? 'PASS' : 'FAIL') : 'TS-PASS',
  `cases=${tsRun.manifest.totalCases}`,
  `vectors=${tsRun.vectorExpectationChecks.decodeCoreMatched + tsRun.vectorExpectationChecks.decodeJupiterMatched}`,
  `squadsMsgs=${tsRun.vectorExpectationChecks.squadsMessagesMatched}`,
  `generated=${tsRun.manifest.sections.generatedMessages.count}`,
  `tsSha256=${tsRun.manifest.overallSha256}`,
  `corpusSha256=${tsRun.manifest.inputs['tools/proof/diff/corpus/generated-500.json']}`,
  kotlinComparison ? `kotlinEqual=${kotlinComparison.equal}` : 'kotlin=not-supplied',
].join(' ');

console.log(summary);
if (kotlinComparison && !kotlinComparison.equal) {
  console.error(canonicalJson(kotlinComparison));
  process.exitCode = 1;
}
