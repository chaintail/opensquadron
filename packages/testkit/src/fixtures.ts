import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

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

/** Read only pinned artifacts. Missing or changed bytes are a hard failure, never a network fetch. */
export function readFixture(name: string): Buffer {
  const pin = Object.hasOwn(fixtureManifest.files, name) ? fixtureManifest.files[name] : undefined;
  if (!pin) throw new Error(`Unpinned fixture: ${name}`);
  const bytes = readFileSync(new URL(name, root));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== pin.bytes || sha256 !== pin.sha256) throw new Error(`Fixture integrity mismatch: ${name}`);
  return bytes;
}

export function verifyFixtures(): { files: number; bytes: number } {
  let bytes = 0;
  for (const name of Object.keys(fixtureManifest.files)) bytes += readFixture(name).length;
  return { files: Object.keys(fixtureManifest.files).length, bytes };
}

export function loadSnapshot(name: SnapshotName): Snapshot {
  return JSON.parse(readFixture(`snapshots/${name}.json`).toString('utf8')) as Snapshot;
}

export function loadFeatures(): Record<string, number | null> {
  return JSON.parse(readFixture('features.json').toString('utf8')) as Record<string, number | null>;
}
