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
      parsed.decodePercolator === tsRun.manifest.sections.decodePercolator.sha256 &&
      parsed.decodePhoenix === tsRun.manifest.sections.decodePhoenix.sha256 &&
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
    task: 'DEC-MIRROR',
    status: fullKotlinVerified ? 'PASS' : 'BLOCKED',
    baseHead: head,
    nodeVersion: process.version,
    summary: fullKotlinVerified
      ? `Zero differences between TypeScript and Kotlin across all 223 decode vectors/messages (95 core, 12 Jupiter, 33 Percolator CLI + 15 VEN-04 single + 4 VEN-04 compiled messages, 40 Phoenix single + 6 sequences + 10 VEN-07 single + 8 VEN-07 compiled messages), 10 Squads stored-message cases and ${tsRun.manifest.sections.generatedMessages.count} generated messages (${tsRun.manifest.totalCases} total cases).`
      : `TypeScript decoded and pinned all ${tsRun.manifest.totalCases} cases; run the Android gate and supply --kotlin-log and --gate-line to verify Kotlin parity.`,
    typescript: {
      status: 'PASS',
      totalCases: tsRun.manifest.totalCases,
      overallSha256: tsRun.manifest.overallSha256,
      sections: {
        decodeCore: { count: tsRun.manifest.sections.decodeCore.count, sha256: tsRun.manifest.sections.decodeCore.sha256 },
        decodeJupiter: { count: tsRun.manifest.sections.decodeJupiter.count, sha256: tsRun.manifest.sections.decodeJupiter.sha256 },
        decodePercolator: { count: tsRun.manifest.sections.decodePercolator.count, sha256: tsRun.manifest.sections.decodePercolator.sha256 },
        decodePhoenix: { count: tsRun.manifest.sections.decodePhoenix.count, sha256: tsRun.manifest.sections.decodePhoenix.sha256 },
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
        decodePercolatorVectors: {
          cases: 52,
          differences: gatePass ? 0 : null,
          verified: gatePass,
          suite: 'opensquadron.chaincore.decode.percolator.PercolatorDecoderTest',
          note: 'Both TS and Kotlin assert exact JSON equality of DecodedAction[] and RiskFlag[] against all 33 ix.json, 15 ven04.json single and 4 ven04.json compiled stored-message vectors under ruling (b).',
        },
        decodePhoenixVectors: {
          cases: 64,
          differences: gatePass ? 0 : null,
          verified: gatePass,
          suite: 'opensquadron.chaincore.decode.phoenix.PhoenixDecoderTest',
          note: 'Both TS and Kotlin assert exact JSON equality of DecodedAction[] and RiskFlag[] against all 40 single, 6 sequence, 10 ven07.json single and 8 ven07.json compiled stored-message vectors.',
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
    staticAuditDivergences: [],
    closedDivergences: [
      {
        id: 'DIV-01',
        wrongSide: 'typescript',
        area: 'System and ComputeBudget trailing bytes',
        resolution: 'packages/decode/src/core/describe/system.ts and misc.ts now verify ByteReader.remaining === 0, failing closed to unknown + UNKNOWN_PROGRAM matching Kotlin.',
      },
      {
        id: 'DIV-02',
        wrongSide: 'typescript',
        area: 'SPL Token / Token-2022 SetAuthority authorityType > 3',
        resolution: 'packages/decode/src/core/builtins.ts now rejects authorityType > 3 so invalid SPL types and Token-2022 extension authorities fail closed to unknown + UNKNOWN_PROGRAM matching Kotlin.',
      },
      {
        id: 'DIV-03',
        wrongSide: 'typescript',
        area: 'Jupiter Perps long collateral mint verification',
        resolution: 'Previously closed on main in packages/venue-jupiter/src/write/decode.ts; locked with differential corpus cases.',
      },
      {
        id: 'DIV-04',
        wrongSide: 'typescript',
        area: 'System seeded instructions seed validation and AllocateWithSeed/AssignWithSeed account count',
        resolution: 'ByteReader.seed() enforces Solana MAX_SEED_LEN (32 bytes) and fatal UTF-8; builtins.ts requires ix.keys[1] for tags 9 and 10 matching Kotlin.',
      },
      {
        id: 'DIV-05',
        wrongSide: 'typescript',
        area: 'StoredMessage duplicate static keys and duplicate stored addressTableLookups',
        resolution: 'packages/decode/src/core/message.ts now rejects duplicate static accountKeys and duplicate stored addressTableLookups[].accountKey matching Kotlin.',
      },
      {
        id: 'DIV-06',
        wrongSide: 'both (kotlin missing NONCE_USE; typescript reason unregisteredProgram)',
        area: 'System Nonce instructions (tags 4, 5, 6, 7, 12)',
        resolution: 'Kotlin Builtins.kt now emits NONCE_USE danger flags for System tags 4, 5, 6, 7, 12; TypeScript builtins.ts unknown() emits reason unsupportedOrMalformedInstruction.',
      },
      {
        id: 'DIV-07',
        wrongSide: 'both (kotlin missing Loader/Stake/Vote adapters; typescript trailing bytes, seed cap and reason)',
        area: 'Default registry program-set parity (BPF Upgradeable Loader, Stake, Vote)',
        resolution: 'Kotlin DecoderRegistry/Builtins now register Loader, Stake and Vote authority-change danger flags; TypeScript enforces remaining === 0, 32-byte fatal UTF-8 seeds and reason unsupportedOrMalformedInstruction.',
      },
    ],
    changeRequests: [],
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
  `vectors=${tsRun.vectorExpectationChecks.decodeCoreMatched + tsRun.vectorExpectationChecks.decodeJupiterMatched + tsRun.vectorExpectationChecks.decodePercolatorMatched + tsRun.vectorExpectationChecks.decodePercolatorVen04Matched + tsRun.vectorExpectationChecks.decodePercolatorMessagesMatched + tsRun.vectorExpectationChecks.decodePhoenixSingleMatched + tsRun.vectorExpectationChecks.decodePhoenixSequenceMatched + tsRun.vectorExpectationChecks.decodePhoenixVen07Matched + tsRun.vectorExpectationChecks.decodePhoenixVen07MessagesMatched}`,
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
