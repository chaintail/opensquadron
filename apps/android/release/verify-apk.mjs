#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT,
  findBuildToolsDir,
  formatSha256Sum,
  normalizeCertSha256,
  parseAapt2Badging,
  parseApksignerOutput,
  parseArgs,
  parseCertSha256List,
  parseManifestXmlTree,
  parseReleaseTag,
  publicR2Url,
  readOwnerAppId,
  readPinnedKeystore,
  resolveBuildTool,
  sha256File,
  verifySha256SumFile,
  writeGithubOutputs,
} from './lib.mjs';

function runTool(bin, args, env) {
  try {
    return execFileSync(bin, args, {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const stderr = (error.stderr ?? '').toString().trim();
    const stdout = (error.stdout ?? '').toString().trim();
    const detail = stderr || stdout || error.message;
    const wrapped = new Error(`${basename(bin)} failed (exit ${error.status ?? 'unknown'}): ${detail}`);
    wrapped.cause = error;
    throw wrapped;
  }
}

function parseOptionalBool(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`expected boolean true/false, got "${value}"`);
}

/**
 * Verifies a signed release APK against every release invariant:
 * - zipalign 4-byte alignment
 * - apksigner v2 signature + single signer + pinned SHA-256 certificate (+ optional ANDROID_CERT_SHA256)
 * - aapt2 badging: applicationId, versionName, versionCode, not debuggable
 * - aapt2 xmltree: not debuggable, PushService android:enabled matches expected push state
 * On pass, writes and re-verifies the .apk.sha256 checksum and writes the .release.json manifest.
 */
export function verifyApk({
  apkPath,
  tag,
  repoRoot = REPO_ROOT,
  expectedAppId = null,
  expectedCertSha256 = null,
  assetlinksCertSha256 = null,
  expectedPush = null,
  commitSha = '',
  r2Prefix = 'android',
  r2PublicUrl = '',
  checksumOut = null,
  metadataOut = null,
  buildToolsDir = undefined,
  env = process.env,
  githubOutput = null,
}) {
  if (!apkPath || !existsSync(apkPath)) {
    throw new Error(`APK not found: ${apkPath}`);
  }
  const size = statSync(apkPath).size;
  if (size <= 0) {
    throw new Error(`APK file is empty: ${apkPath}`);
  }

  const parsedTag = parseReleaseTag(tag);
  const appId = expectedAppId ?? readOwnerAppId(repoRoot);
  const pinnedCert = normalizeCertSha256(
    expectedCertSha256 ?? readPinnedKeystore(repoRoot).sha256,
  );
  const assetlinksList = parseCertSha256List(
    assetlinksCertSha256 ?? env.ANDROID_CERT_SHA256 ?? '',
  );
  const pushExpectation = parseOptionalBool(expectedPush);

  const resolvedBuildTools =
    buildToolsDir !== undefined ? buildToolsDir : findBuildToolsDir();
  const zipalignBin = resolveBuildTool('zipalign', resolvedBuildTools);
  const apksignerBin = resolveBuildTool('apksigner', resolvedBuildTools);
  const aapt2Bin = resolveBuildTool('aapt2', resolvedBuildTools);

  const findings = [];

  try {
    runTool(zipalignBin, ['-c', '-v', '4', apkPath], env);
  } catch (error) {
    findings.push(`ZIPALIGN_FAIL ${error.message}`);
  }

  let sigInfo = null;
  try {
    const out = runTool(apksignerBin, ['verify', '--verbose', '--print-certs', apkPath], env);
    sigInfo = parseApksignerOutput(out);
    if (!sigInfo.verifies) {
      findings.push('APKSIGNER_UNVERIFIED apksigner output did not report Verifies');
    }
    if (!sigInfo.v2) {
      findings.push('APKSIGNER_NO_V2 APK Signature Scheme v2 is not verified');
    }
    if (sigInfo.signerCount !== 1 || sigInfo.signers.length !== 1) {
      findings.push(
        `APKSIGNER_SIGNER_COUNT expected exactly 1 signer, found count=${sigInfo.signerCount} parsed=${sigInfo.signers.length}`,
      );
    } else {
      const actualCert = sigInfo.signers[0].sha256;
      if (!actualCert) {
        findings.push('APKSIGNER_NO_CERT_SHA256 signer #1 SHA-256 digest missing');
      } else {
        if (actualCert !== pinnedCert) {
          findings.push(
            `CERT_MISMATCH expected ${pinnedCert}, got ${actualCert}`,
          );
        }
        if (assetlinksList.length > 0 && !assetlinksList.includes(actualCert)) {
          findings.push(
            `ASSETLINKS_CERT_MISMATCH signer cert ${actualCert} is absent from ANDROID_CERT_SHA256`,
          );
        }
      }
    }
  } catch (error) {
    findings.push(`APKSIGNER_FAIL ${error.message}`);
  }

  let badging = null;
  try {
    const out = runTool(aapt2Bin, ['dump', 'badging', apkPath], env);
    badging = parseAapt2Badging(out);
    if (badging.packageName !== appId) {
      findings.push(
        `APP_ID_MISMATCH expected "${appId}", got "${badging.packageName}"`,
      );
    }
    if (badging.versionName !== parsedTag.versionName) {
      findings.push(
        `VERSION_NAME_MISMATCH expected "${parsedTag.versionName}", got "${badging.versionName}"`,
      );
    }
    if (badging.versionCode !== parsedTag.versionCode) {
      findings.push(
        `VERSION_CODE_MISMATCH expected ${parsedTag.versionCode}, got ${badging.versionCode}`,
      );
    }
    if (badging.debuggable) {
      findings.push('APK_DEBUGGABLE release APK has application-debuggable set');
    }
  } catch (error) {
    findings.push(`AAPT2_BADGING_FAIL ${error.message}`);
  }

  let manifest = null;
  try {
    const out = runTool(
      aapt2Bin,
      ['dump', 'xmltree', apkPath, '--file', 'AndroidManifest.xml'],
      env,
    );
    manifest = parseManifestXmlTree(out);
    if (manifest.applicationDebuggable) {
      findings.push('MANIFEST_DEBUGGABLE AndroidManifest.xml sets android:debuggable=true');
    }
    if (pushExpectation !== null) {
      if (!manifest.pushServiceFound) {
        findings.push('PUSH_SERVICE_MISSING opensquadron.push.PushService not found in AndroidManifest.xml');
      } else if (manifest.pushServiceEnabled !== pushExpectation) {
        findings.push(
          `PUSH_STATE_MISMATCH expected PushService android:enabled=${pushExpectation}, got ${manifest.pushServiceEnabled}`,
        );
      }
    }
  } catch (error) {
    findings.push(`AAPT2_XMLTREE_FAIL ${error.message}`);
  }

  if (findings.length > 0) {
    return { ok: false, findings, metadata: null, checksumPath: null, metadataPath: null };
  }

  const apkSha256 = sha256File(apkPath);
  const apkFilename = basename(apkPath);
  const cleanPrefix = (r2Prefix || 'android').replace(/^\/+|\/+$/g, '');

  const finalChecksumPath = checksumOut ?? `${apkPath}.sha256`;
  mkdirSync(dirname(finalChecksumPath), { recursive: true });
  writeFileSync(finalChecksumPath, formatSha256Sum(apkSha256, apkFilename), 'utf8');
  verifySha256SumFile(finalChecksumPath, apkPath);

  const apkKey = `${cleanPrefix}/${parsedTag.tag}/${apkFilename}`;
  const checksumFilename = basename(finalChecksumPath);
  const checksumKey = `${cleanPrefix}/${parsedTag.tag}/${checksumFilename}`;
  const certSha256 = sigInfo.signers[0].sha256;

  const metadata = {
    tag: parsedTag.tag,
    versionName: parsedTag.versionName,
    versionCode: parsedTag.versionCode,
    channel: parsedTag.channel,
    prerelease: parsedTag.prerelease,
    applicationId: badging.packageName,
    minSdk: badging.minSdk,
    targetSdk: badging.targetSdk,
    commit: commitSha || null,
    builtAt: new Date().toISOString(),
    pushEnabled: manifest.pushServiceFound ? manifest.pushServiceEnabled : false,
    certSha256,
    signingSchemes: {
      v1: sigInfo.v1,
      v2: sigInfo.v2,
      v3: sigInfo.v3,
    },
    apk: {
      filename: apkFilename,
      size,
      sha256: apkSha256,
      key: apkKey,
      url: publicR2Url(r2PublicUrl, apkKey),
    },
    checksum: {
      filename: checksumFilename,
      key: checksumKey,
      url: publicR2Url(r2PublicUrl, checksumKey),
    },
  };

  const finalMetadataPath =
    metadataOut ?? join(dirname(apkPath), parsedTag.metadataFilename);
  mkdirSync(dirname(finalMetadataPath), { recursive: true });
  writeFileSync(finalMetadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');

  writeGithubOutputs(githubOutput, {
    apk_sha256: apkSha256,
    apk_size: String(size),
    cert_sha256: certSha256,
    checksum_path: finalChecksumPath,
    metadata_path: finalMetadataPath,
    push_enabled: String(metadata.pushEnabled),
  });

  return {
    ok: true,
    findings: [],
    metadata,
    checksumPath: finalChecksumPath,
    metadataPath: finalMetadataPath,
  };
}

function main(argv) {
  const args = parseArgs(argv);
  const result = verifyApk({
    apkPath: args.apk ? resolve(args.apk) : null,
    tag: args.tag ?? process.env.RELEASE_TAG,
    repoRoot: args['repo-root'] ? resolve(args['repo-root']) : REPO_ROOT,
    expectedAppId: args['expected-app-id'] ?? null,
    expectedCertSha256: args['expected-cert-sha256'] ?? null,
    assetlinksCertSha256: args['assetlinks-cert-sha256'] ?? null,
    expectedPush: args['expected-push'] ?? null,
    commitSha: args.commit ?? process.env.GITHUB_SHA ?? '',
    r2Prefix: args['r2-prefix'] ?? process.env.ANDROID_R2_PREFIX ?? 'android',
    r2PublicUrl: args['r2-public-url'] ?? process.env.ANDROID_R2_PUBLIC_URL ?? '',
    checksumOut: args['checksum-out'] ? resolve(args['checksum-out']) : null,
    metadataOut: args['metadata-out'] ? resolve(args['metadata-out']) : null,
    buildToolsDir: args['build-tools-dir'] ? resolve(args['build-tools-dir']) : undefined,
    env: process.env,
    githubOutput: args['github-output'] ?? process.env.GITHUB_OUTPUT ?? null,
  });

  if (!result.ok) {
    for (const finding of result.findings) console.error(finding);
    console.log(`FAIL verify-apk findings=${result.findings.length}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `PASS verify-apk tag=${result.metadata.tag} versionCode=${result.metadata.versionCode} ` +
      `appId=${result.metadata.applicationId} push=${result.metadata.pushEnabled} ` +
      `cert=${result.metadata.certSha256} sha256=${result.metadata.apk.sha256}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`VERIFY_APK_ERROR ${error.message}`);
    process.exitCode = 2;
  }
}
