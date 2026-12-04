import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { AddressSchema, SigSchema } from '@opensquadron/contracts';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.hasOwn(value, key);
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function decodedLength(value) {
  let integer = 0n;
  for (const char of value) integer = integer * 58n + BigInt(alphabet.indexOf(char));
  let bytes = 0;
  for (; integer > 0n; integer >>= 8n) bytes++;
  return bytes + (value.match(/^1+/)?.[0].length ?? 0);
}

export async function filesUnder(directory) {
  const files = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`symbolic link is not evidence: ${path}`);
    if (entry.isDirectory()) files.push(...await filesUnder(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function base58(value, schema, length, label) {
  if (!schema.safeParse(value).success || decodedLength(value) !== length) {
    throw new Error(`invalid ${label}`);
  }
  return value;
}

// These are verifier input records, not a new application contract. Public chain
// identifiers use the existing contracts schemas, with decoded byte lengths checked.
export function proofEntries(document, file) {
  const entries = [];
  function visit(value, pointer) {
    if (Array.isArray(value)) return value.forEach((item, i) => visit(item, `${pointer}/${i}`));
    if (typeof value === 'string' && SigSchema.safeParse(value).success && decodedLength(value) === 64) {
      throw new Error(`${file}#${pointer}: unannotated signature`);
    }
    if (!object(value)) return;
    const keys = Object.keys(value).filter(key => /^(?:sig|signature)$/i.test(key) || /(?:Sig|Signature|_sig|_signature)$/.test(key));
    for (const key of keys) {
      const signature = value[key];
      // A null optional signature asserts no transaction. Anything else needs an
      // explicit assertion, including signatures named fillSig or executeSignature.
      if (signature === null) continue;
      const location = `${file}#${pointer}/${key}`;
      try {
        base58(signature, SigSchema, 64, 'signature');
        base58(value.programId, AddressSchema, 32, 'programId');
        base58(value.signer, AddressSchema, 32, 'signer');
        if (!own(value, 'expectedError')) throw new Error('expectedError must be explicit (null for success)');
        const error = value.expectedError;
        // Solana TransactionError is a unit-variant string or an externally tagged
        // object. Never accept a wildcard boolean such as expectedError: true.
        if (error !== null && !(typeof error === 'string' && error.length > 0) &&
            !(object(error) && Object.keys(error).length === 1)) throw new Error('invalid expectedError');
        if (own(value, 'expectedErrorName') && (error === null || typeof value.expectedErrorName !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(value.expectedErrorName))) {
          throw new Error('expectedErrorName needs a failure and an exact program error name');
        }
        entries.push({ signature, programId: value.programId, signer: value.signer, expectedError: error,
          ...(own(value, 'expectedErrorName') ? { expectedErrorName: value.expectedErrorName } : {}), location });
      } catch (error) { throw new Error(`${location}: ${error.message}`); }
    }
    for (const [key, child] of Object.entries(value)) {
      if (keys.includes(key)) continue;
      if (/signatures$/i.test(key) && !Array.isArray(child) && !object(child)) {
        throw new Error(`${file}#${pointer}/${key}: signatures must contain annotated records`);
      }
      if (/signatures$/i.test(key) && Array.isArray(child) && child.some(item => !object(item))) {
        throw new Error(`${file}#${pointer}/${key}: signatures must contain annotated records`);
      }
      if (typeof child === 'string' && SigSchema.safeParse(child).success && decodedLength(child) === 64) {
        throw new Error(`${file}#${pointer}/${key}: unannotated signature`);
      }
      if (Array.isArray(child) && child.some(item => typeof item === 'string' &&
          SigSchema.safeParse(item).success && decodedLength(item) === 64)) {
        throw new Error(`${file}#${pointer}/${key}: unannotated signature array`);
      }
      visit(child, `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`);
    }
  }
  visit(document, '');
  return entries;
}

export async function inspectProof(directory) {
  const files = (await filesUnder(directory)).filter(file => file.endsWith('.json'));
  const inventory = [];
  const entries = [];
  let gates = 0;
  for (const file of files) {
    const bytes = await readFile(file);
    const doc = JSON.parse(bytes);
    if (!object(doc) && !Array.isArray(doc)) throw new Error(`${file}: proof must be an object or array`);
    if (relative(directory, file).split(sep)[0] === 'gates') {
      if (!object(doc) || Object.keys(doc).length === 0) throw new Error(`${file}: empty gate result`);
      // Gates do not share a result schema yet. Preserve measured refusals and
      // heterogeneous HTTP/local results; do not turn a recorded failure into pass.
      gates++;
    }
    inventory.push({ file: relative(directory, file), sha256: sha256(bytes) });
    entries.push(...proofEntries(doc, file));
  }
  return { files: inventory, gates, entries };
}

export async function inspectVectors(directory) {
  const paths = (await filesUnder(directory)).filter(file => file.endsWith('.json'));
  const files = new Map();
  for (const path of paths) {
    const bytes = await readFile(path);
    files.set(path, { doc: JSON.parse(bytes), sha256: sha256(bytes) });
  }
  if (!files.size) throw new Error('no committed vectors');
  let cases = 0;
  let manifests = 0;
  for (const [path, { doc }] of files) {
    if (path.endsWith(`${sep}manifest.json`)) {
      if (!object(doc.files) || !Object.keys(doc.files).length) throw new Error(`${path}: empty vector manifest`);
      manifests++;
      const base = resolve(path, '..');
      for (const [name, expected] of Object.entries(doc.files)) {
        const target = resolve(base, name);
        if (!target.startsWith(`${base}${sep}`)) throw new Error(`${path}: vector path escapes manifest directory`);
        const actual = files.get(target);
        if (!actual || actual.sha256 !== expected.sha256) throw new Error(`${path}: hash mismatch for ${name}`);
        if (expected.cases !== undefined && actual.doc.cases?.length !== expected.cases) throw new Error(`${path}: case count mismatch for ${name}`);
      }
    } else if (Array.isArray(doc.cases)) {
      if (!doc.cases.length) throw new Error(`${path}: empty vectors`);
      cases += doc.cases.length;
    }
  }
  if (!manifests || !cases) throw new Error('vectors need a manifest and nonempty cases');
  return { manifests, cases, files: [...files].map(([path, value]) => ({ file: relative(directory, path), sha256: value.sha256 })) };
}
