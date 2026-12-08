import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

export type SnapshotName = 'jupiter' | 'percolator';
export interface Snapshot {
  slot: number;
  blockTime: number;
  accounts: Record<string, { owner: string; lamports: string; executable: boolean; data: string }>;
}
export interface FixtureFile {
  sha256: string;
  bytes: number;
  programId?: string;
  deploySlot?: number;
  slot?: number;
  blockTime?: number;
  accounts?: number;
}
export interface FixtureManifest {
  version: number;
  runtime: string;
  files: Record<string, FixtureFile>;
}

const root = new URL('../fixtures/', import.meta.url);
export const fixtureManifest: FixtureManifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));

/**
 * Pinned files that this repository does not redistribute (fixtures/external.json). Their pins stay in the
 * manifest; `npm -w @opensquadron/testkit run fetch-programs` downloads them from mainnet and checks the pin.
 */
export interface ExternalFixture { name: string; reason: string; fetch: string }
export const externalFixtures: Record<string, ExternalFixture> = JSON.parse(readFileSync(new URL('external.json', root), 'utf8'));
export const JUPITER_PROGRAM_FIXTURE = 'programs/PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu.so';

export class MissingFixtureError extends Error {
  readonly fixture: string;
  constructor(fixture: string, external: ExternalFixture) {
    super(`${external.name} is not in the repository (${fixture}). ${external.reason} Fetch it with: ${external.fetch}`);
    this.name = 'MissingFixtureError';
    this.fixture = fixture;
  }
}

/** True when the pinned file is on disk. Only external fixtures may be absent; integrity is still checked on read. */
export function fixtureAvailable(name: string): boolean {
  return existsSync(new URL(name, root));
}

/** node:test `skip` value: false when every named fixture is present, otherwise the reason and the fetch command. */
export function skipWithoutFixture(...names: string[]): false | string {
  const missing = names.filter(name => !fixtureAvailable(name));
  if (missing.length === 0) return false;
  const fetch = [...new Set(missing.map(name => externalFixtures[name]?.fetch ?? 'restore the pinned file'))].join('; ');
  return `missing fixture ${missing.join(', ')} (not redistributed); fetch with: ${fetch}`;
}

/** Skip value for tests that execute the Jupiter Perpetuals program. */
export const skipWithoutJupiter: false | string = skipWithoutFixture(JUPITER_PROGRAM_FIXTURE);

/** Read only pinned artifacts. Missing or changed bytes are a hard failure, never a network fetch. */
export function readFixture(name: string): Buffer {
  const pin = Object.hasOwn(fixtureManifest.files, name) ? fixtureManifest.files[name] : undefined;
  if (!pin) throw new Error(`Unpinned fixture: ${name}`);
  if (Object.hasOwn(externalFixtures, name) && !fixtureAvailable(name)) throw new MissingFixtureError(name, externalFixtures[name]!);
  const bytes = readFileSync(new URL(name, root));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== pin.bytes || sha256 !== pin.sha256) throw new Error(`Fixture integrity mismatch: ${name}`);
  return bytes;
}

/** Verify every pinned file on disk. External fixtures that were not fetched are listed in `absent`, not read. */
export function verifyFixtures(): { files: number; bytes: number; absent: string[] } {
  let bytes = 0;
  const absent: string[] = [];
  for (const name of Object.keys(fixtureManifest.files)) {
    if (Object.hasOwn(externalFixtures, name) && !fixtureAvailable(name)) { absent.push(name); continue; }
    bytes += readFixture(name).length;
  }
  return { files: Object.keys(fixtureManifest.files).length, bytes, absent };
}

export function loadSnapshot(name: SnapshotName): Snapshot {
  return JSON.parse(readFixture(`snapshots/${name}.json`).toString('utf8')) as Snapshot;
}

export function loadFeatures(): Record<string, number | null> {
  return JSON.parse(readFixture('features.json').toString('utf8')) as Record<string, number | null>;
}
