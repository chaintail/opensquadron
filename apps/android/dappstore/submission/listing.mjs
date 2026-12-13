import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readOwnerAppId } from '../../release/lib.mjs';
import { bannerPng } from '../assets/render.mjs';
import { checked, digest, email, file, instant, keys, parse, publicLink, requireThat, root, sha, store, text } from './common.mjs';

export function checkListing(cfg) {
  const bad = 'Unexpected manifest or non-draft status. Keep owner inputs private.';
  keys(cfg, ['format', 'package', 'listing', 'icon', 'banner', 'publisherTemplate', 'publisher', 'signedRelease', 'screenshots', 'visualApproval'], bad);
  requireThat(cfg.format === 'opensquadron-listing-v1' && cfg.icon === 'assets/icon.png' &&
    cfg.banner === 'assets/banner.svg' && cfg.publisherTemplate === 'assets/publisher.example.json' &&
    cfg.publisher === null && cfg.signedRelease === null && cfg.visualApproval === false &&
    Array.isArray(cfg.screenshots) && !cfg.screenshots.length, bad);
  const { listing } = cfg;
  keys(listing, ['name', 'subtitle', 'description', 'whatsNew'], 'Unexpected listing fields.');
  requireThat(cfg.package === 'com.opensquadron.app' && cfg.package === readOwnerAppId() &&
    file(join(store, '../app/build.gradle.kts')).includes('applicationId = appId') &&
    listing.name === 'OpenSquadron' && file(join(store, '../app/src/main/AndroidManifest.xml')).includes(`android:label="${listing.name}"`),
  'Manifest, Gradle, owner decision and listing identity must agree.');
  requireThat(text(listing.name, 25) && text(listing.subtitle, 50) && text(listing.description, 10_000) &&
    text(listing.whatsNew, 10_000), 'Check listing lengths, release notes and unfinished text.');
}

export function draftInputs() {
  const config = file(join(store, 'config.yaml'));
  const cfg = parse(config);
  checkListing(cfg);
  const icon = file(join(store, cfg.icon), 5_000_000);
  const brand = file(join(root, 'packages/ui-tokens/brand/app-icon-512.png'), 5_000_000);
  requireThat(icon.equals(brand), 'Icon differs from the official artwork.');
  const banner = checked('Check rsvg-convert and the pinned artwork.', bannerPng);
  const form = parse(file(join(store, cfg.publisherTemplate)));
  const pins = { configSha256: sha(config), iconSha256: sha(icon), bannerSha256: sha(banner) };
  return { cfg, form, pins, icon, banner };
}

export function checkImages(images) {
  const input = Buffer.concat(images.flatMap((image) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(image.length);
    return [len, image];
  }));
  const result = checked('Image inspection failed. Check Python 3, Pillow and the PNG files.', () =>
    parse(execFileSync('python3', ['-I', join(import.meta.dirname, 'images.py')], {
      input, timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'],
    })));
  if (result.error) requireThat(false, `Image inspection failed. ${result.error}.`);
  requireThat(result.screenshots === images.length - 2, 'Check PNG size, opacity, dimensions, duplicates and metadata.');
  return result;
}

function money(amounts) {
  requireThat(amounts && typeof amounts === 'object' && !Array.isArray(amounts) && Object.keys(amounts).length,
    'Itemize all quoted costs, including confirmed zeroes.');
  return Object.entries(amounts).map(([unit, amount]) => {
    requireThat(/^[A-Z]{2,10}$/.test(unit) && typeof amount === 'string' &&
      /^(0|[1-9]\d{0,14})(\.\d{1,18})?$/.test(amount), 'Use exact nonnegative decimal strings with currency codes.');
    const [whole, fraction = ''] = amount.split('.');
    return [unit, BigInt(whole + fraction.padEnd(18, '0'))];
  });
}

function checkFees({ fees, totals }) {
  const sum = new Map();
  for (const line of Object.values(fees)) {
    for (const [unit, amount] of money(line)) sum.set(unit, (sum.get(unit) ?? 0n) + amount);
  }
  const quoted = money(totals);
  requireThat(quoted.length === sum.size && quoted.every(([unit, amount]) => amount === sum.get(unit)),
    'Quoted totals do not match the fee lines by denomination.');
}

export function checkPublisher(data, { form, pins }) {
  const bad = 'Complete the private publisher form exactly. Do not add credentials or extra fields.';
  keys(data, Object.keys(form), bad);
  for (const field of ['portal', 'approval', 'release']) keys(data[field], Object.keys(form[field]), bad);
  const { portal, approval } = data;
  keys(portal.fees, Object.keys(form.portal.fees), bad);
  for (const field of ['portal', 'approval']) {
    for (const [name, value] of Object.entries(form[field])) {
      if (value === false) requireThat(data[field][name] === true, `Owner check pending: ${name}.`);
    }
  }
  requireThat(text(data.publisherName, 160) && ['individual', 'organization'].includes(data.profileType) &&
    email(data.contactEmail) && email(data.supportEmail), 'Supply the approved publisher profile and contact addresses.');
  for (const field of ['publisherWebsite', 'appWebsite']) publicLink(data[field]);
  const policy = publicLink(data.privacyUrl);
  requireThat(policy !== publicLink(data.termsUrl) && policy !== publicLink(data.eulaUrl),
    'The privacy policy needs its own public page.');
  requireThat(['R2', 'ArDrive', 'S3'].includes(portal.storage), 'Confirm the storage provider.');
  instant(portal.checkedAt);
  checkFees(portal);
  instant(approval.capturedAt);
  requireThat(text(approval.deviceModel, 100), 'Record the device model.');
  for (const [key, value] of Object.entries(pins)) {
    requireThat(approval[key] === value, 'The reviewed listing or artwork changed. Repeat the review.');
  }
  const { screenshots } = approval;
  requireThat(Array.isArray(screenshots) && screenshots.length >= 4 && screenshots.length <= 8 &&
    screenshots.every(digest) && new Set(screenshots).size === screenshots.length, 'Supply four to eight distinct approved capture hashes.');
  return screenshots.map((_, index) => `0${index + 1}.png`);
}
