import { createHash, createHmac } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const TAG_RE = /^android-(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-rc([1-9][0-9]*))?$/;
const APP_ID_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const MAX_VERSION_CODE = 2_100_000_000;

/**
 * Parses an Android release tag (`android-X.Y.Z` or `android-X.Y.Z-rcN`) and computes
 * a strictly monotonic Android versionCode:
 *   major * 1_000_000 + minor * 10_000 + patch * 100 + (rc ?? 99)
 * so every RC precedes its final release (`0.1.0-rc1` < `0.1.0-rc2` < `0.1.0` < `0.1.1-rc1`).
 */
export function parseReleaseTag(rawTag) {
  if (typeof rawTag !== 'string' || !rawTag.trim()) {
    throw new Error('release tag is required (expected android-X.Y.Z or android-X.Y.Z-rcN)');
  }
  const tag = rawTag.trim();
  const match = TAG_RE.exec(tag);
  if (!match) {
    throw new Error(`invalid release tag "${tag}": expected android-X.Y.Z or android-X.Y.Z-rcN`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const rc = match[4] !== undefined ? Number(match[4]) : null;

  if (major > 2000) throw new Error(`tag "${tag}": major version ${major} exceeds maximum 2000`);
  if (minor > 99) throw new Error(`tag "${tag}": minor version ${minor} exceeds maximum 99`);
  if (patch > 99) throw new Error(`tag "${tag}": patch version ${patch} exceeds maximum 99`);
  if (rc !== null && (rc < 1 || rc > 98)) {
    throw new Error(`tag "${tag}": release candidate number ${rc} must be between 1 and 98`);
  }

  const rcSlot = rc ?? 99;
  const versionCode = major * 1_000_000 + minor * 10_000 + patch * 100 + rcSlot;
  if (!Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > MAX_VERSION_CODE) {
    throw new Error(`tag "${tag}": derived versionCode ${versionCode} is out of Android bounds`);
  }

  const versionName = tag.slice('android-'.length);
  const prerelease = rc !== null;
  const channel = prerelease ? 'rc' : 'stable';

  return {
    tag,
    major,
    minor,
    patch,
    rc,
    versionName,
    versionCode,
    prerelease,
    channel,
    apkFilename: `opensquadron-${versionName}.apk`,
    checksumFilename: `opensquadron-${versionName}.apk.sha256`,
    metadataFilename: `opensquadron-${versionName}.release.json`,
  };
}

/** Reads an answered-or-default decision from docs/decisions/owner.json. */
export function readOwnerDecision(key, repoRoot = REPO_ROOT) {
  const path = join(repoRoot, 'docs/decisions/owner.json');
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const entry = Array.isArray(doc.decisions) ? doc.decisions.find((d) => d.key === key) : null;
  if (!entry) throw new Error(`docs/decisions/owner.json has no decision with key "${key}"`);
  return entry.answered === true && entry.answer && typeof entry.answer === 'object'
    ? entry.answer
    : entry.default;
}

/** Reads the Android applicationId from docs/decisions/owner.json. */
export function readOwnerAppId(repoRoot = REPO_ROOT) {
  const decision = readOwnerDecision('appId', repoRoot);
  const id = decision?.androidApplicationId;
  if (typeof id !== 'string' || !APP_ID_RE.test(id)) {
    throw new Error(`docs/decisions/owner.json has invalid androidApplicationId: ${String(id)}`);
  }
  return id;
}

/** Reads the pinned Android release keystore alias and SHA-256 fingerprint from proof/rig-keys.json. */
export function readPinnedKeystore(repoRoot = REPO_ROOT) {
  const path = join(repoRoot, 'proof/rig-keys.json');
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  const ks = doc?.androidReleaseKeystore;
  if (!ks || typeof ks !== 'object') {
    throw new Error('proof/rig-keys.json is missing androidReleaseKeystore');
  }
  const alias = typeof ks.alias === 'string' ? ks.alias.trim() : '';
  if (!alias) throw new Error('proof/rig-keys.json androidReleaseKeystore.alias is empty');
  const sha256 = normalizeCertSha256(ks.sha256);
  return { alias, sha256 };
}

/**
 * Normalizes a SHA-256 certificate fingerprint (plain 64-char hex or colon-separated hex)
 * into canonical uppercase colon-separated form (`AA:BB:...:FF`).
 */
export function normalizeCertSha256(raw) {
  if (typeof raw !== 'string') {
    throw new Error(`certificate SHA-256 fingerprint must be a string, got ${typeof raw}`);
  }
  const trimmed = raw.trim();
  const compact = trimmed.replaceAll(':', '');
  if (!/^[0-9a-fA-F]{64}$/.test(compact)) {
    throw new Error(`invalid SHA-256 certificate fingerprint: "${trimmed}"`);
  }
  if (trimmed.includes(':') && !/^([0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2}$/.test(trimmed)) {
    throw new Error(`malformed colon-separated SHA-256 certificate fingerprint: "${trimmed}"`);
  }
  const upper = compact.toUpperCase();
  const pairs = [];
  for (let i = 0; i < 64; i += 2) pairs.push(upper.slice(i, i + 2));
  return pairs.join(':');
}

/** Parses a comma- or whitespace-separated list of SHA-256 certificate fingerprints. */
export function parseCertSha256List(raw) {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((item) => normalizeCertSha256(item));
}

/** Formats a raw DER certificate buffer as a canonical colon-separated SHA-256 fingerprint. */
export function certDerToSha256(derBuffer) {
  if (!Buffer.isBuffer(derBuffer) || derBuffer.length === 0) {
    throw new Error('certificate DER bytes are empty');
  }
  const hex = createHash('sha256').update(derBuffer).digest('hex');
  return normalizeCertSha256(hex);
}

/** Computes lowercase SHA-256 hex digest of a file. */
export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** Computes lowercase MD5 hex digest of a file (for S3/R2 single-part ETag verification). */
export function md5File(filePath) {
  return createHash('md5').update(readFileSync(filePath)).digest('hex');
}

/** Formats a GNU sha256sum-compatible checksum file line (`<hex>  <basename>\n`). */
export function formatSha256Sum(hex, filename) {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`invalid SHA-256 hex digest: ${hex}`);
  const cleanName = basename(filename);
  if (!cleanName || cleanName !== filename || /[\r\n]/.test(cleanName)) {
    throw new Error(`checksum filename must be a plain basename, got: ${filename}`);
  }
  return `${hex}  ${cleanName}\n`;
}

/** Verifies a GNU sha256sum file against an APK on disk. */
export function verifySha256SumFile(sumFilePath, targetFilePath) {
  const content = readFileSync(sumFilePath, 'utf8');
  const lines = content.split('\n').filter((line) => line.length > 0);
  if (lines.length !== 1) {
    throw new Error(`checksum file ${sumFilePath} must contain exactly 1 line, found ${lines.length}`);
  }
  const match = /^([0-9a-f]{64})  ([^\r\n/\\]+)$/.exec(lines[0]);
  if (!match) {
    throw new Error(`checksum file ${sumFilePath} has invalid format: "${lines[0]}"`);
  }
  const [, expectedHash, expectedName] = match;
  const actualName = basename(targetFilePath);
  if (expectedName !== actualName) {
    throw new Error(`checksum filename mismatch: file lists "${expectedName}", target is "${actualName}"`);
  }
  const actualHash = sha256File(targetFilePath);
  if (actualHash !== expectedHash) {
    throw new Error(`checksum mismatch for ${actualName}: expected ${expectedHash}, got ${actualHash}`);
  }
  return { sha256: actualHash, filename: actualName };
}

function compareSemverDir(a, b) {
  const pa = a.split(/[.-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  const pb = b.split(/[.-]/).map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return a.localeCompare(b);
}

/**
 * Resolves the directory containing Android SDK build-tools (`apksigner`, `zipalign`, `aapt2`).
 * Checks explicit override, ANDROID_HOME / ANDROID_SDK_ROOT (preferring 35.0.0 then highest),
 * and returns null if callers should fall back to PATH lookup.
 */
export function findBuildToolsDir(options = {}) {
  const explicit = options.buildToolsDir ?? process.env.ANDROID_BUILD_TOOLS_DIR;
  if (explicit) {
    if (!existsSync(explicit) || !statSync(explicit).isDirectory()) {
      throw new Error(`ANDROID_BUILD_TOOLS_DIR does not exist or is not a directory: ${explicit}`);
    }
    return explicit;
  }
  const sdkRoots = [
    options.androidHome ?? process.env.ANDROID_HOME,
    options.androidSdkRoot ?? process.env.ANDROID_SDK_ROOT,
  ].filter(Boolean);

  for (const sdkRoot of sdkRoots) {
    const btRoot = join(sdkRoot, 'build-tools');
    if (!existsSync(btRoot) || !statSync(btRoot).isDirectory()) continue;
    const preferred = join(btRoot, '35.0.0');
    if (existsSync(preferred) && hasRequiredBuildTools(preferred)) return preferred;
    const candidates = readdirSync(btRoot)
      .filter((name) => {
        const dir = join(btRoot, name);
        return statSync(dir).isDirectory() && hasRequiredBuildTools(dir);
      })
      .sort(compareSemverDir);
    if (candidates.length > 0) return join(btRoot, candidates[candidates.length - 1]);
  }
  return null;
}

function hasRequiredBuildTools(dir) {
  return ['apksigner', 'zipalign', 'aapt2'].every((tool) => existsSync(join(dir, tool)));
}

/** Resolves a build-tools executable path, using buildToolsDir if available, otherwise PATH name. */
export function resolveBuildTool(toolName, buildToolsDir = findBuildToolsDir()) {
  if (buildToolsDir) {
    const full = join(buildToolsDir, toolName);
    if (!existsSync(full)) {
      throw new Error(`build tool "${toolName}" not found in ${buildToolsDir}`);
    }
    return full;
  }
  return toolName;
}

/** Parses `apksigner verify --verbose --print-certs` output. */
export function parseApksignerOutput(stdout) {
  const lines = stdout.split(/\r?\n/);
  const verifies = lines.some((line) => line.trim() === 'Verifies');
  const scheme = (n) => {
    const re = new RegExp(`^Verified using v${n} scheme\\b[^:]*:\\s*(true|false)\\s*$`, 'i');
    for (const line of lines) {
      const m = re.exec(line.trim());
      if (m) return m[1].toLowerCase() === 'true';
    }
    return false;
  };
  let signerCount = null;
  const signers = new Map();
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const countMatch = /^Number of signers:\s*(\d+)$/i.exec(line);
    if (countMatch) signerCount = Number(countMatch[1]);
    const shaMatch = /^Signer #(\d+) certificate SHA-256 digest:\s*([0-9a-fA-F:]+)$/i.exec(line);
    if (shaMatch) {
      const idx = Number(shaMatch[1]);
      const entry = signers.get(idx) ?? { index: idx };
      entry.sha256 = normalizeCertSha256(shaMatch[2]);
      signers.set(idx, entry);
    }
    const dnMatch = /^Signer #(\d+) certificate DN:\s*(.+)$/i.exec(line);
    if (dnMatch) {
      const idx = Number(dnMatch[1]);
      const entry = signers.get(idx) ?? { index: idx };
      entry.dn = dnMatch[2].trim();
      signers.set(idx, entry);
    }
  }
  const orderedSigners = [...signers.values()].sort((a, b) => a.index - b.index);
  return {
    verifies,
    v1: scheme(1),
    v2: scheme(2),
    v3: scheme(3),
    signerCount: signerCount ?? orderedSigners.length,
    signers: orderedSigners,
  };
}

/** Parses `aapt2 dump badging <apk>` output. */
export function parseAapt2Badging(stdout) {
  const lines = stdout.split(/\r?\n/);
  const pkgLine = lines.find((line) => line.startsWith('package:'));
  if (!pkgLine) throw new Error('aapt2 badging output is missing a package: line');

  const attr = (name) => {
    const m = new RegExp(`\\b${name}=(['"])([^'"]*)\\1`).exec(pkgLine);
    return m ? m[2] : null;
  };
  const packageName = attr('name');
  const versionCodeRaw = attr('versionCode');
  const versionName = attr('versionName');
  if (!packageName || !versionCodeRaw || versionName === null) {
    throw new Error(`aapt2 package line is incomplete: ${pkgLine}`);
  }
  if (!/^\d+$/.test(versionCodeRaw)) {
    throw new Error(`aapt2 versionCode is not a non-negative integer: ${versionCodeRaw}`);
  }
  const simpleProp = (key) => {
    const re = new RegExp(`^${key}:(['"])([^'"]*)\\1$`);
    for (const line of lines) {
      const m = re.exec(line.trim());
      if (m) return m[2];
    }
    return null;
  };
  const debuggable = lines.some((line) => line.trim() === 'application-debuggable');
  return {
    packageName,
    versionCode: Number(versionCodeRaw),
    versionName,
    minSdk: simpleProp('sdkVersion'),
    targetSdk: simpleProp('targetSdkVersion'),
    debuggable,
  };
}

function parseXmlTreeBool(rawValue) {
  const v = rawValue.trim().toLowerCase();
  if (v === 'false' || v === '(type 0x12)0x0' || v === '0x0' || v === '0') return false;
  if (
    v === 'true' ||
    v === '(type 0x12)0xffffffff' ||
    v === '(type 0x12)0x1' ||
    v === '0xffffffff' ||
    v === '0x1' ||
    v === '1'
  ) {
    return true;
  }
  throw new Error(`unrecognized xmltree boolean value: "${rawValue}"`);
}

/**
 * Inspects `aapt2 dump xmltree <apk> --file AndroidManifest.xml` output for:
 * - application android:debuggable attribute
 * - opensquadron.push.PushService presence and android:enabled state
 */
export function parseManifestXmlTree(stdout, serviceClassName = 'opensquadron.push.PushService') {
  const lines = stdout.split(/\r?\n/);
  let applicationDebuggable = false;
  let inApplication = false;
  let appIndent = -1;

  const services = [];
  let currentService = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (currentService && indent <= currentService.indent) {
      services.push(currentService);
      currentService = null;
    }
    if (inApplication && indent <= appIndent) {
      inApplication = false;
      appIndent = -1;
    }

    const elemMatch = /^E:\s+([A-Za-z0-9_.-]+)/.exec(trimmed);
    if (elemMatch) {
      const tagName = elemMatch[1];
      if (tagName === 'application') {
        inApplication = true;
        appIndent = indent;
      } else if (tagName === 'service') {
        currentService = { indent, name: null, enabled: true, hasEnabledAttr: false };
      }
      continue;
    }

    const attrMatch = /^A:\s+([^=]+)=(.+)$/.exec(trimmed);
    if (!attrMatch) continue;
    const attrKey = attrMatch[1].trim();
    const attrVal = attrMatch[2].trim();

    if (inApplication && indent === appIndent + 2 && /(?:^|[:/])debuggable(?:\(0x[0-9a-fA-F]+\))?$/.test(attrKey)) {
      applicationDebuggable = parseXmlTreeBool(attrVal);
    }

    if (currentService && indent === currentService.indent + 2) {
      if (/(?:^|[:/])name(?:\(0x[0-9a-fA-F]+\))?$/.test(attrKey)) {
        const quoted = /^"([^"]+)"/.exec(attrVal);
        currentService.name = quoted ? quoted[1] : attrVal;
      } else if (/(?:^|[:/])enabled(?:\(0x[0-9a-fA-F]+\))?$/.test(attrKey)) {
        currentService.enabled = parseXmlTreeBool(attrVal);
        currentService.hasEnabledAttr = true;
      }
    }
  }
  if (currentService) services.push(currentService);

  const pushService = services.find((svc) => svc.name === serviceClassName) ?? null;
  return {
    applicationDebuggable,
    pushServiceFound: pushService !== null,
    pushServiceEnabled: pushService ? pushService.enabled : null,
  };
}

/**
 * Decodes and validates a Firebase `google-services.json` payload (raw JSON or base64-encoded JSON)
 * and confirms it contains an Android client matching `expectedPackageName`.
 */
export function parseGoogleServicesJson(rawInput, expectedPackageName) {
  if (typeof rawInput !== 'string' || !rawInput.trim()) {
    throw new Error('Firebase configuration payload is empty');
  }
  const trimmed = rawInput.trim();
  let jsonText;
  if (trimmed.startsWith('{')) {
    jsonText = trimmed;
  } else {
    const compact = trimmed.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]+=*$/.test(compact) || compact.length % 4 !== 0) {
      throw new Error('ANDROID_GOOGLE_SERVICES_JSON is neither valid JSON nor valid base64');
    }
    jsonText = Buffer.from(compact, 'base64').toString('utf8').trim();
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    throw new Error(`ANDROID_GOOGLE_SERVICES_JSON does not decode to valid JSON: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('google-services.json root must be a JSON object');
  }
  if (!Array.isArray(parsed.client) || parsed.client.length === 0) {
    throw new Error('google-services.json must contain a non-empty client array');
  }
  const packageNames = parsed.client
    .map((c) => c?.client_info?.android_client_info?.package_name)
    .filter((name) => typeof name === 'string' && name.length > 0);
  if (expectedPackageName && !packageNames.includes(expectedPackageName)) {
    throw new Error(
      `google-services.json does not include package "${expectedPackageName}" (found: ${packageNames.join(', ') || 'none'})`,
    );
  }
  return {
    jsonText: `${JSON.stringify(parsed, null, 2)}\n`,
    projectId: parsed.project_info?.project_id ?? null,
    packageNames,
  };
}

/** Appends single-line key=value outputs to a GitHub Actions output file. */
export function writeGithubOutputs(outputFile, outputs) {
  if (!outputFile) return;
  const lines = [];
  for (const [key, value] of Object.entries(outputs)) {
    const str = String(value);
    if (/[\r\n]/.test(str)) {
      throw new Error(`GitHub output "${key}" must not contain newlines`);
    }
    lines.push(`${key}=${str}`);
  }
  appendFileSync(outputFile, `${lines.join('\n')}\n`, 'utf8');
}

function encodeRfc3986(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Encodes an S3/R2 object path (bucket + slash-delimited key) per AWS SigV4 canonical URI rules. */
export function canonicalS3Path(bucket, key) {
  const cleanBucket = bucket.replace(/^\/+|\/+$/g, '');
  const cleanKey = key.replace(/^\/+/, '');
  if (!cleanBucket || !cleanKey) throw new Error('R2 bucket and object key must be non-empty');
  const segments = [cleanBucket, ...cleanKey.split('/').filter((s) => s.length > 0)];
  return `/${segments.map(encodeRfc3986).join('/')}`;
}

function hmacSha256(key, data) {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/**
 * Signs an S3-compatible PUT request for Cloudflare R2 using AWS Signature Version 4.
 * Computes the real SHA-256 payload digest so R2 validates object integrity in transit.
 */
export function buildR2PutHeaders({
  endpoint,
  bucket,
  key,
  body,
  contentType,
  cacheControl,
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  service = 's3',
  now = new Date(),
}) {
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('R2 S3 credentials require both accessKeyId and secretAccessKey');
  }
  const url = new URL(endpoint);
  const canonicalUri = canonicalS3Path(bucket, key);
  const payloadHash = createHash('sha256').update(body).digest('hex');

  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const amzDate = iso; // YYYYMMDDTHHMMSSZ
  const dateStamp = iso.slice(0, 8);

  const headerMap = {
    'content-type': contentType,
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (cacheControl) headerMap['cache-control'] = cacheControl;

  const sortedNames = Object.keys(headerMap).sort();
  const canonicalHeaders = `${sortedNames.map((k) => `${k}:${headerMap[k].trim()}`).join('\n')}\n`;
  const signedHeaders = sortedNames.join(';');

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const requestUrl = `${url.origin}${canonicalUri}`;
  const headers = {
    'Content-Type': contentType,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: authorization,
  };
  if (cacheControl) headers['Cache-Control'] = cacheControl;

  return { requestUrl, headers, payloadHash, amzDate, signedHeaders, signature };
}

/** Joins an optional R2 public base URL with an object key, or returns null when unset. */
export function publicR2Url(publicBaseUrl, key) {
  if (!publicBaseUrl || !publicBaseUrl.trim()) return null;
  const base = publicBaseUrl.trim().replace(/\/+$/, '');
  const cleanKey = key.replace(/^\/+/, '');
  return `${base}/${cleanKey}`;
}

/** Parses CLI flags of the form `--key value` and boolean `--flag`. */
export function parseArgs(argv, booleanFlags = new Set()) {
  const result = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      result._.push(token);
      continue;
    }
    const name = token.slice(2);
    if (booleanFlags.has(name)) {
      result[name] = true;
      continue;
    }
    const eq = name.indexOf('=');
    if (eq >= 0) {
      result[name.slice(0, eq)] = name.slice(eq + 1);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`flag --${name} requires a value`);
    }
    result[name] = value;
    i++;
  }
  return result;
}
