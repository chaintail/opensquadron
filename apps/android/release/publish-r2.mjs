#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildR2PutHeaders,
  md5File,
  parseArgs,
  parseReleaseTag,
  publicR2Url,
  writeGithubOutputs,
} from './lib.mjs';

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
const CHANNEL_CACHE = 'public, max-age=60, must-revalidate';

/** Selects S3 SigV4 credentials or Cloudflare API token mode from environment variables. */
export function resolveR2Auth(env = process.env, explicitEndpoint = null) {
  const accessKeyId = (env.R2_ACCESS_KEY_ID ?? '').trim();
  const secretAccessKey = (env.R2_SECRET_ACCESS_KEY ?? '').trim();
  const accountId = (env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  const endpoint = (explicitEndpoint ?? env.R2_ENDPOINT ?? '').trim();

  if (accessKeyId || secretAccessKey) {
    if (!accessKeyId || !secretAccessKey) {
      throw new Error('R2 S3 mode requires both R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY');
    }
    const resolvedEndpoint =
      endpoint || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
    if (!resolvedEndpoint) {
      throw new Error('R2 S3 mode requires CLOUDFLARE_ACCOUNT_ID or R2_ENDPOINT');
    }
    return {
      mode: 's3',
      endpoint: resolvedEndpoint,
      accessKeyId,
      secretAccessKey,
      region: (env.R2_REGION ?? 'auto').trim() || 'auto',
    };
  }

  const apiToken = (env.CLOUDFLARE_R2_API_TOKEN || env.CLOUDFLARE_API_TOKEN || '').trim();
  if (apiToken && accountId) {
    return {
      mode: 'wrangler',
      apiToken,
      accountId,
    };
  }

  throw new Error(
    'missing Cloudflare R2 credentials: set (R2_ACCESS_KEY_ID + R2_SECRET_ACCESS_KEY + CLOUDFLARE_ACCOUNT_ID) ' +
      'or (CLOUDFLARE_R2_API_TOKEN or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID)',
  );
}

async function uploadS3Object({ auth, bucket, key, filePath, contentType, cacheControl }) {
  const body = readFileSync(filePath);
  const expectedMd5 = md5File(filePath);
  const signed = buildR2PutHeaders({
    endpoint: auth.endpoint,
    bucket,
    key,
    body,
    contentType,
    cacheControl,
    accessKeyId: auth.accessKeyId,
    secretAccessKey: auth.secretAccessKey,
    region: auth.region,
  });

  const response = await fetch(signed.requestUrl, {
    method: 'PUT',
    headers: signed.headers,
    body,
  });

  if (!response.ok) {
    const errBody = (await response.text().catch(() => '')).slice(0, 400);
    throw new Error(
      `R2 PUT ${bucket}/${key} failed with HTTP ${response.status} ${response.statusText}: ${errBody}`,
    );
  }

  const rawEtag = response.headers.get('etag');
  if (rawEtag) {
    const cleanEtag = rawEtag.replace(/^W\//, '').replace(/^"|"$/g, '').toLowerCase();
    if (/^[0-9a-f]{32}$/.test(cleanEtag) && cleanEtag !== expectedMd5) {
      throw new Error(
        `R2 ETag mismatch for ${bucket}/${key}: expected MD5 ${expectedMd5}, got ${cleanEtag}`,
      );
    }
  }
}

function uploadWranglerObject({
  auth,
  bucket,
  key,
  filePath,
  contentType,
  cacheControl,
  wranglerBin = 'npx',
  wranglerPrefixArgs = ['--yes', 'wrangler@4'],
  env = process.env,
}) {
  execFileSync(
    wranglerBin,
    [
      ...wranglerPrefixArgs,
      'r2',
      'object',
      'put',
      `${bucket}/${key}`,
      '--file',
      filePath,
      '--remote',
      '--content-type',
      contentType,
      '--cache-control',
      cacheControl,
    ],
    {
      env: {
        ...env,
        CLOUDFLARE_API_TOKEN: auth.apiToken,
        CLOUDFLARE_ACCOUNT_ID: auth.accountId,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

/**
 * Publishes the signed APK, SHA-256 checksum, release metadata, and channel pointer
 * (`latest.json` for stable releases or `latest-rc.json` for prereleases) to Cloudflare R2.
 */
export async function publishToR2({
  apkPath,
  checksumPath,
  metadataPath,
  tag,
  bucket = 'opensquadron-releases',
  prefix = 'android',
  publicBaseUrl = '',
  endpoint = null,
  env = process.env,
  wranglerBin = 'npx',
  wranglerPrefixArgs = ['--yes', 'wrangler@4'],
  githubOutput = null,
}) {
  for (const [label, path] of [
    ['APK', apkPath],
    ['checksum', checksumPath],
    ['metadata', metadataPath],
  ]) {
    if (!path || !existsSync(path)) {
      throw new Error(`${label} file not found: ${path}`);
    }
  }
  const cleanBucket = (bucket || '').trim();
  if (!cleanBucket) throw new Error('R2 bucket name is required');

  const parsedTag = parseReleaseTag(tag);
  const cleanPrefix = (prefix || 'android').replace(/^\/+|\/+$/g, '');
  const auth = resolveR2Auth(env, endpoint);

  const apkKey = `${cleanPrefix}/${parsedTag.tag}/${basename(apkPath)}`;
  const checksumKey = `${cleanPrefix}/${parsedTag.tag}/${basename(checksumPath)}`;
  const metadataKey = `${cleanPrefix}/${parsedTag.tag}/${basename(metadataPath)}`;
  const latestKey = `${cleanPrefix}/${parsedTag.prerelease ? 'latest-rc.json' : 'latest.json'}`;

  const uploads = [
    {
      key: apkKey,
      filePath: apkPath,
      contentType: 'application/vnd.android.package-archive',
      cacheControl: IMMUTABLE_CACHE,
    },
    {
      key: checksumKey,
      filePath: checksumPath,
      contentType: 'text/plain; charset=utf-8',
      cacheControl: IMMUTABLE_CACHE,
    },
    {
      key: metadataKey,
      filePath: metadataPath,
      contentType: 'application/json; charset=utf-8',
      cacheControl: IMMUTABLE_CACHE,
    },
    {
      key: latestKey,
      filePath: metadataPath,
      contentType: 'application/json; charset=utf-8',
      cacheControl: CHANNEL_CACHE,
    },
  ];

  for (const item of uploads) {
    if (auth.mode === 's3') {
      await uploadS3Object({ auth, bucket: cleanBucket, ...item });
    } else {
      uploadWranglerObject({
        auth,
        bucket: cleanBucket,
        ...item,
        wranglerBin,
        wranglerPrefixArgs,
        env,
      });
    }
  }

  const result = {
    mode: auth.mode,
    bucket: cleanBucket,
    apkKey,
    checksumKey,
    metadataKey,
    latestKey,
    apkUrl: publicR2Url(publicBaseUrl, apkKey) ?? '',
    checksumUrl: publicR2Url(publicBaseUrl, checksumKey) ?? '',
    metadataUrl: publicR2Url(publicBaseUrl, metadataKey) ?? '',
    latestUrl: publicR2Url(publicBaseUrl, latestKey) ?? '',
  };

  writeGithubOutputs(githubOutput, {
    r2_mode: result.mode,
    r2_bucket: result.bucket,
    r2_apk_key: result.apkKey,
    r2_checksum_key: result.checksumKey,
    r2_metadata_key: result.metadataKey,
    r2_latest_key: result.latestKey,
    r2_apk_url: result.apkUrl,
    r2_checksum_url: result.checksumUrl,
    r2_latest_url: result.latestUrl,
  });

  return result;
}

async function main(argv) {
  const args = parseArgs(argv);
  const result = await publishToR2({
    apkPath: args.apk ? resolve(args.apk) : null,
    checksumPath: args.checksum ? resolve(args.checksum) : null,
    metadataPath: args.metadata ? resolve(args.metadata) : null,
    tag: args.tag ?? process.env.RELEASE_TAG,
    bucket: args.bucket ?? process.env.ANDROID_R2_BUCKET ?? 'opensquadron-releases',
    prefix: args.prefix ?? process.env.ANDROID_R2_PREFIX ?? 'android',
    publicBaseUrl: args['public-url'] ?? process.env.ANDROID_R2_PUBLIC_URL ?? '',
    endpoint: args.endpoint ?? null,
    env: process.env,
    githubOutput: args['github-output'] ?? process.env.GITHUB_OUTPUT ?? null,
  });
  console.log(
    `PASS publish-r2 mode=${result.mode} bucket=${result.bucket} apk=${result.apkKey} latest=${result.latestKey}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`PUBLISH_R2_ERROR ${error.message}`);
    process.exitCode = 1;
  });
}
