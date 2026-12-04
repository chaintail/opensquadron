#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './lib.mjs';

/** Renders Markdown release notes for GitHub Releases from verified release metadata. */
export function renderReleaseNotes(metadata, options = {}) {
  const pushText = metadata.pushEnabled
    ? 'Enabled (built with Firebase configuration)'
    : 'Off (built without Firebase configuration)';
  const r2ApkUrl = options.r2ApkUrl || metadata.apk?.url || '';
  const r2ChecksumUrl = options.r2ChecksumUrl || metadata.checksum?.url || '';

  const lines = [
    `## OpenSquadron Android ${metadata.versionName}`,
    '',
    '| Field | Value |',
    '|---|---|',
    `| Tag | \`${metadata.tag}\` |`,
    `| Version name | \`${metadata.versionName}\` |`,
    `| Version code | \`${metadata.versionCode}\` |`,
    `| Application ID | \`${metadata.applicationId}\` |`,
    `| Commit | \`${metadata.commit ?? 'unknown'}\` |`,
    `| Push notifications | ${pushText} |`,
    `| APK file | \`${metadata.apk.filename}\` (${metadata.apk.size} bytes) |`,
    `| APK SHA-256 | \`${metadata.apk.sha256}\` |`,
    `| Signing certificate SHA-256 | \`${metadata.certSha256}\` |`,
    '',
  ];

  if (r2ApkUrl || r2ChecksumUrl) {
    lines.push('### Direct downloads (R2)', '');
    if (r2ApkUrl) lines.push(`- APK: ${r2ApkUrl}`);
    if (r2ChecksumUrl) lines.push(`- SHA-256 checksum: ${r2ChecksumUrl}`);
    lines.push('');
  }

  lines.push(
    '### Verify before installing',
    '',
    '```sh',
    `sha256sum -c ${metadata.checksum.filename}`,
    `apksigner verify --print-certs ${metadata.apk.filename}`,
    '```',
    '',
    `Confirm the signer certificate SHA-256 matches \`${metadata.certSha256}\` (also recorded in \`proof/rig-keys.json\`).`,
    '',
    '---',
    'Independent open-source project. Not affiliated with Squads Labs.',
    '',
  );

  return lines.join('\n');
}

/** Renders a concise Markdown summary for `$GITHUB_STEP_SUMMARY`. */
export function renderStepSummary(metadata, options = {}) {
  const lines = [
    `### Android release: \`${metadata.tag}\``,
    '',
    '| Property | Value |',
    '|---|---|',
    `| Published | ${options.published ? 'yes' : 'no (dry run)'} |`,
    `| Version | \`${metadata.versionName}\` (code \`${metadata.versionCode}\`, channel \`${metadata.channel}\`) |`,
    `| Application ID | \`${metadata.applicationId}\` |`,
    `| Push | ${metadata.pushEnabled ? 'enabled' : 'off (no Firebase secret)'} |`,
    `| APK | \`${metadata.apk.filename}\` (${metadata.apk.size} bytes) |`,
    `| APK SHA-256 | \`${metadata.apk.sha256}\` |`,
    `| Certificate SHA-256 | \`${metadata.certSha256}\` |`,
  ];
  if (options.r2Bucket && options.r2ApkKey) {
    lines.push(`| R2 object | \`${options.r2Bucket}/${options.r2ApkKey}\` |`);
  }
  if (options.r2ApkUrl) {
    lines.push(`| R2 URL | ${options.r2ApkUrl} |`);
  }
  if (options.githubReleaseUrl) {
    lines.push(`| GitHub Release | ${options.githubReleaseUrl} |`);
  }
  lines.push('');
  return lines.join('\n');
}

function main(argv) {
  const args = parseArgs(argv, new Set(['summary', 'published']));
  if (!args.metadata) throw new Error('--metadata <path> is required');
  const metadata = JSON.parse(readFileSync(resolve(args.metadata), 'utf8'));
  const text = args.summary
    ? renderStepSummary(metadata, {
        published: Boolean(args.published),
        r2Bucket: args['r2-bucket'] ?? '',
        r2ApkKey: args['r2-apk-key'] ?? '',
        r2ApkUrl: args['r2-apk-url'] ?? '',
        githubReleaseUrl: args['release-url'] ?? '',
      })
    : renderReleaseNotes(metadata, {
        r2ApkUrl: args['r2-apk-url'] ?? '',
        r2ChecksumUrl: args['r2-checksum-url'] ?? '',
      });

  if (args.out) {
    const outPath = resolve(args.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, text, 'utf8');
    console.log(`PASS release-notes out=${outPath}`);
  } else {
    process.stdout.write(text);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`RELEASE_NOTES_ERROR ${error.message}`);
    process.exitCode = 1;
  }
}
