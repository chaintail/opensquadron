/** H6 uses string-valued finding inputs across SDK, HTTP and browser callers.
 * Positive observations survive unrelated gaps. Only a scoped report can pass. */
import { SigSchema } from '@opensquadron/contracts';
import type { Address, ProposalView, SquadronSnapshot } from '@opensquadron/contracts';
import { address, hasProposalScope, innerNonceHits, type NonceEvidence } from './nonce.ts';

function count(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

export function nonceSummary(snapshot: SquadronSnapshot, proposals?: ProposalView[], nonce?: NonceEvidence) {
  const inputs: Record<string, string> = { multisig: snapshot.multisig, nonceEvidenceVersion: '2' };
  const missing = new Set<string>();
  const members = new Set(snapshot.members.map(m => m.key));
  inputs.nonceMembers = [...members].sort().join(',');
  inputs.nonceLatestIndex = snapshot.transactionIndex;
  const scoped = new Map<Address, ProposalView>();
  for (const p of proposals ?? []) {
    if (p.multisig !== snapshot.multisig || !hasProposalScope(p) || BigInt(p.index) > BigInt(snapshot.transactionIndex) ||
        scoped.has(p.pdas.proposal)) missing.add('proposal scope');
    else scoped.set(p.pdas.proposal, p);
  }

  const scan = nonce?.signatures;
  const coverage = scan?.coverage;
  const markers: string[] = [];
  if (scan && coverage && count(coverage.references) && count(coverage.inspected) && count(coverage.limit) &&
      count(scan.proposalsScanned) && coverage.limit >= 1 && coverage.limit <= 1000 &&
      Array.isArray(coverage.proposals) && Array.isArray(coverage.incomplete) && Array.isArray(coverage.signers) && Array.isArray(scan.hits)) {
    const covered = new Set(coverage.proposals);
    const issues = new Set<string>(coverage.incomplete.filter(s =>
      ['unavailable', 'invalid', 'missing', 'failed', 'truncated', 'unsupported'].includes(s)));
    if (coverage.signers.some(k => !members.has(k)) || (coverage.inspected && !coverage.signers.length)) issues.add('signer');
    if (coverage.incomplete.length || issues.size || covered.size !== scoped.size || covered.size !== coverage.proposals.length ||
        coverage.proposals.some(p => !scoped.has(p)) || scan.proposalsScanned !== scoped.size ||
        coverage.inspected !== coverage.references || coverage.inspected < scoped.size ||
        coverage.references > coverage.limit * scoped.size || (scoped.size && coverage.references === coverage.limit * scoped.size)) {
      missing.add('signature scan');
    }
    if (issues.size) inputs.historyIssues = [...issues].join(',');
    inputs.referenceLimit = String(coverage.limit);
    if (coverage.references || !missing.has('signature scan')) {
      inputs.referencesInspected = String(coverage.inspected);
      inputs.referencesSeen = String(coverage.references);
      inputs.proposalsScanned = String(scan.proposalsScanned);
    }
    for (const hit of scan.hits) {
      const p = [...scoped.values()].find(row => row.index === hit?.proposalIndex);
      if (p && covered.has(p.pdas.proposal) && SigSchema.safeParse(hit.signature).success && coverage.inspected > 0 &&
          (hit.reason === 'advanceNonceFirst' || hit.reason === 'nonceBlockhash')) {
        markers.push(`${p.index}:${hit.reason}:${hit.signature}`);
      } else missing.add('signature scan');
    }
    if (markers.length) inputs.signatureHits = markers.join(',');
  } else missing.add('signature scan');

  const accounts = new Map<Address, Address>();
  const accountRead = nonce?.accounts;
  if (accountRead && Array.isArray(accountRead.found)) {
    const checked = accountRead.checkedMembers;
    const verified = new Set(Array.isArray(checked) ? checked.filter(m => address(m) && members.has(m)) : []);
    if (Array.isArray(checked)) inputs.membersChecked = String(verified.size);
    if (!verified.size || verified.size !== snapshot.members.length || verified.size !== checked?.length) missing.add('member nonce accounts');
    for (const a of accountRead.found) {
      if (a && address(a.address) && address(a.authority) && members.has(a.authority) && address(a.nonce) && !accounts.has(a.address)) {
        accounts.set(a.address, a.authority);
      } else missing.add('member nonce accounts');
    }
    if (accounts.size || !missing.has('member nonce accounts')) inputs.memberNonceAccounts = String(accounts.size);
    if (accounts.size) inputs.nonceAccounts = [...accounts].map(([a, authority]) => `${a}:${authority}`).join(',');
  } else missing.add('member nonce accounts');

  let instructions = 0;
  if (proposals) {
    if (BigInt(scoped.size) !== BigInt(snapshot.transactionIndex)) missing.add('proposal scope');
    const inner = innerNonceHits([...scoped.values()]);
    inputs.proposalSampleSize = String(scoped.size);
    inputs.nonceProposals = [...scoped.keys()].sort().join(',');
    if (inner.undecodable.length) {
      inputs.undecodableInner = inner.undecodable.join(',');
      missing.add('inner messages');
    }
    instructions = inner.hits.length;
    if (instructions) inputs.innerNonceProposals = inner.hits.map(h => `${h.proposalIndex}:${h.ops.join('+')}`).join(',');
  } else missing.add('inner messages');

  if (missing.size) inputs.notRun = [...missing].join(',');
  return { inputs, markers: markers.length, instructions, accounts: accounts.size, complete: !missing.size };
}
