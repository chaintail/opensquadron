#!/usr/bin/env node
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checked, file, json, outside, parse, requireThat, ReviewError, sha } from './common.mjs';
import { freeze, verifyFrozen } from './frozen.mjs';
import { checkImages, checkPublisher, draftInputs } from './listing.mjs';

function save(destination, files) {
  const dir = resolve(destination);
  const parent = outside(dirname(dir));
  const output = join(parent, basename(dir));
  const names = Object.keys(files).sort();
  const sums = names.map((name) => `${sha(files[name])}  ${name}\n`).join('');
  // Never replace a prior review or write its completion marker before every file exists.
  checked('Use a new private output directory. Discard any incomplete output.', () => {
    mkdirSync(output, { mode: 0o700 });
    for (const name of [...names, 'SHA256SUMS']) {
      writeFileSync(join(output, name), name === 'SHA256SUMS' ? sums : files[name], { flag: 'wx', mode: 0o600 });
    }
  });
  return { files: names.length + 1, digest: sha(sums) };
}

export function review([command, ...args]) {
  const bundle = command === 'bundle';
  requireThat((command === 'draft' && args.length === 1) || (bundle && args.length === 3),
    'Use draft OUTPUT or bundle INPUT OUTPUT INDEPENDENT_APK_SHA256.');
  const draft = draftInputs();
  const { cfg, form, pins, icon, banner } = draft;
  const { whatsNew, ...copy } = cfg.listing;
  const listing = { package: cfg.package, ...copy };
  const files = { 'icon.png': icon, 'banner.png': banner, 'whats-new.txt': whatsNew + '\n' };
  const status = { stage: bundle ? 'private-owner-review' : 'incomplete-draft', submissionAuthorized: false, pins };
  if (bundle) {
    const [directory, , hash] = args;
    const input = outside(directory);
    requireThat(outside(dirname(resolve(args[1]))) !== input, 'Keep the packet separate from publisher inputs.');
    const owner = parse(file(join(input, 'publisher.json')));
    const names = checkPublisher(owner, draft);
    const { portal, release, approval, ...profile } = owner;
    const parsed = freeze(release, hash);
    const expected = ['publisher.json', ...names, parsed.apkFilename, parsed.checksumFilename, parsed.metadataFilename];
    requireThat(isDeepStrictEqual(readdirSync(input).sort(), expected.sort()), 'Provide only the publisher form, numbered captures and three release files.');
    names.forEach((name, index) => {
      const bytes = file(join(input, name), 3_000_000);
      requireThat(sha(bytes) === approval.screenshots[index], 'The ordered screenshots differ from their approved hashes.');
      files[name] = bytes;
    });
    status.images = checkImages([icon, banner, ...names.map((name) => files[name])]);
    if (Math.min(...status.images.dimensions) < 1080) {
      status.imageAdvice = 'The store recommends at least 1080 pixels on both axes.';
    }
    const result = checked('Check APK integrity, metadata and local Android verification tools.', () => verifyFrozen(input, parsed, owner));
    Object.assign(files, result.files);
    Object.assign(listing, profile);
    Object.assign(status, { packaging: result.abi, release, ownerDeclarations: { portal, approval } });
  } else {
    status.images = checkImages([icon, banner]);
    status.outstanding = [
      'Confirm publisher eligibility, package and name availability, wallet retention and quoted charges.',
      'Approve contacts, public pages, legal material, and matching in-app text and links.',
      'Check both local freeze tags, signed APK, checksum, metadata and certificate.',
      'Verify arm64 phone operation and obtain four to eight approved captures.',
      'Review listing copy, icon, banner and all charges before any portal action.',
    ];
    files['publisher.example.json'] = json(form);
  }
  files['listing.json'] = json(listing);
  files['status.json'] = json(status);
  return { stage: status.stage, ...save(bundle ? args[1] : args[0], files) };
}

if (import.meta.main) {
  try {
    const { stage, files, digest } = review(process.argv.slice(2));
    console.log(`ok ${stage} files=${files} manifest=${digest} submission-authorized=false`);
  } catch (error) {
    console.error('Blocked.', error instanceof ReviewError ? error.message : 'Check local dependencies and packet inputs.');
    process.exitCode = 1;
  }
}
