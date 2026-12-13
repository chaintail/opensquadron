import { SigSchema, type Finding, type ProposalView, type SquadronSnapshot } from "@opensquadron/contracts";
import { innerNonceHits, proposalPda, transactionPda } from "@opensquadron/squads";
import { PublicKey } from "@solana/web3.js";
import type { CheckRow } from "./model.ts";
import { W } from "./words.ts";

export interface NonceContext {
  notes: string[];
  accounts: { account: string; authority: string }[];
  references: { index: string; signature: string; marker: string }[];
  instructions: { index: string; operations: string }[];
  target?: string;
  members: boolean;
}

function entries(value?: string): string[] {
  return value ? value.split(",") : [];
}

function count(value?: string): number | undefined {
  return value && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
}

function validKey(value?: string): value is string {
  try { return !!value && value.length <= 44 && new PublicKey(value).toBase58() === value; }
  catch { return false; }
}

function matching(p: ProposalView, multisig: string): boolean {
  try {
    return p.multisig === multisig && p.read.match && p.index !== "0" &&
      proposalPda(multisig, p.index) === p.pdas.proposal && transactionPda(multisig, p.index) === p.pdas.transaction;
  } catch { return false; }
}

/** Health can receive a partial finding, an older result or no H6 at all.
 * Never turn provider prose into a link or treat a missing count as a zero. */
export function nonceCheck(f: Finding | undefined, snapshot?: SquadronSnapshot, proposals?: ProposalView[]): CheckRow {
  const context: NonceContext = { notes: [], accounts: [], references: [], instructions: [], members: false };
  const row: CheckRow = {
    id: "H6", name: W.names.H6, verdict: f?.verdict === "stop" ? "stop" : "review", ran: false,
    evidence: f ? "The nonce result lacks current evidence." : "No durable nonce result was supplied.", nonce: context,
  };
  const { accounts, references, instructions, notes } = context;
  const i = f?.inputs;
  if (!i || !snapshot || !proposals || !f.sources.some(source => source.source === "chain" && source.observedAt > 0 && (source.slot ?? 0) > 0) ||
      i.nonceEvidenceVersion !== "2" || i.multisig !== snapshot.multisig ||
      i.nonceLatestIndex !== snapshot.transactionIndex || i.nonceMembers !== snapshot.members.map(m => m.key).sort().join(",")) {
    if (i?.signatureHits) row.evidence = "A reported nonce warning lacks a verified transaction reference.";
    notes.push("Open Proposals to inspect the instructions. Check member nonce accounts and transaction history separately.");
    return row;
  }

  const members = new Set(snapshot.members.map(m => m.key));
  const scope = new Set(entries(i.nonceProposals));
  const bound = new Map(proposals.filter(p => scope.has(p.pdas.proposal) && p.multisig === snapshot.multisig && p.read.match)
    .map(p => [p.index, p]));
  const linked = (index: string) => {
    const p = bound.get(index);
    return !!p && matching(p, snapshot.multisig);
  };
  const gaps = new Set(entries(i.notRun));
  const issues = new Set(entries(i.historyIssues));
  const badInstructions = entries(i.undecodableInner);
  for (const value of entries(i.nonceAccounts)) {
    const [account, authority, extra] = value.split(":");
    if (extra === undefined && validKey(account) && validKey(authority) && members.has(authority)) accounts.push({ account, authority });
  }
  for (const value of entries(i.signatureHits)) {
    const [index, reason, signature, extra] = value.split(":");
    const marker = reason === "advanceNonceFirst" ? "First instruction advances a nonce" :
      reason === "nonceBlockhash" ? "Blockhash matches a stored nonce" : null;
    if (extra === undefined && index && linked(index) && marker && signature && SigSchema.safeParse(signature).success) {
      references.push({ index, signature, marker });
    }
  }
  for (const value of entries(i.innerNonceProposals)) {
    const [index, ops, extra] = value.split(":");
    if (extra === undefined && index && linked(index) && ops && ops.split("+").every(s => ["advance", "withdraw", "initialize", "authorize"].includes(s))) {
      instructions.push({ index, operations: ops.split("+").join(", ") });
    }
  }

  const size = count(i.proposalSampleSize);
  const checked = count(i.membersChecked);
  const scanned = count(i.proposalsScanned);
  const limit = count(i.referenceLimit);
  const seen = count(i.referencesSeen);
  const inspected = count(i.referencesInspected);
  const fullScope = size === bound.size && size === scope.size && size === proposals.length &&
    String(size) === snapshot.transactionIndex && !gaps.has("proposal scope");
  const fullMembers = checked === snapshot.members.length && checked > 0 && count(i.memberNonceAccounts) === accounts.length &&
    !gaps.has("member nonce accounts");
  const fullHistory = limit && limit <= 1000 && scanned === size && inspected !== undefined && inspected === seen &&
    size !== undefined && inspected >= size && (size ? inspected < limit * size : inspected === 0) &&
    !issues.size && !gaps.has("signature scan");
  const complete = fullScope && fullMembers && !!fullHistory && !badInstructions.length && !gaps.size &&
    references.length === entries(i.signatureHits).length && accounts.length === entries(i.nonceAccounts).length &&
    instructions.length === entries(i.innerNonceProposals).length;
  const positive = accounts.length > 0 || references.length > 0 || instructions.length > 0;
  if (complete && !positive && f.verdict === "pass") {
    // The proposals and the finding can refresh separately. An earlier clean
    // result cannot vouch for an instruction that is unreadable in this view.
    const local = innerNonceHits(proposals);
    if (local.undecodable.length || local.hits.length) {
      row.evidence = "The nonce result does not match the current proposal instructions.";
      notes.push("Open Proposals and check the current records.");
      context.target = local.hits.find(h => linked(h.proposalIndex))?.proposalIndex ?? local.undecodable.find(linked);
      return row;
    }
    row.ran = true;
    row.verdict = "pass";
    row.evidence = W.h6Pass;
    notes.push(`Account lookups covered ${checked} ${checked === 1 ? "member" : "members"}. The history check read ${inspected} transaction ${inspected === 1 ? "reference" : "references"} across ${size} ${size === 1 ? "proposal" : "proposals"}, up to ${limit} per proposal.`);
    return row;
  }
  row.ran = complete && positive;
  if (references.length) {
    row.verdict = "stop";
    row.evidence = "A transaction referencing a proposal has a nonce marker.";
    notes.push("A reference alone cannot tell you who signed or whether a vote occurred.");
  }
  if (instructions.length) {
    if (!references.length) row.evidence = "A proposal contains a nonce instruction.";
    else notes.push("A proposal also contains a nonce instruction.");
    notes.push("A proposed instruction may never execute.");
  }
  if (accounts.length) {
    const authority = "A nonce account names a member as authority.";
    if (!references.length && !instructions.length) row.evidence = authority;
    else notes.push(authority);
    notes.push("That authority alone does not show that the account was used.");
  }
  const unavailable = checked === undefined && limit === undefined;
  if (!positive && f.verdict !== "stop") {
    if (badInstructions.length) row.evidence = "Some proposal instructions could not be checked.";
    else if (unavailable) row.evidence = "This view checks proposal instructions only.";
    else if (!fullHistory || !fullMembers || !fullScope) row.evidence = "The nonce check is incomplete.";
  }
  if (!fullScope) notes.push("The available proposals do not cover every index.");
  if (badInstructions.length && positive) notes.push("Some proposal instructions could not be checked.");
  if (unavailable) {
    notes.push("This view does not read member nonce accounts or transaction history. Check those records separately.");
  } else {
    if (!fullMembers) {
      if (checked !== undefined && checked < members.size) notes.push(`Member nonce account queries completed for ${checked} of ${members.size} members.`);
      else notes.push("Member nonce account records are unavailable.");
    }
    if (!fullHistory) {
      if (issues.has("missing")) notes.push("At least one transaction or history record was unavailable.");
      if (issues.has("failed")) notes.push("At least one referenced transaction failed.");
      if (issues.has("truncated")) notes.push("The history reached its per-proposal limit. Older records may be missing.");
      if (issues.has("unsupported") || issues.has("invalid") || issues.has("signer")) notes.push("Some transaction instructions or signing accounts could not be verified.");
      if (!issues.size || issues.has("unavailable")) notes.push("Transaction history was unavailable or incomplete.");
    }
  }
  context.target = references[0]?.index ?? instructions[0]?.index ?? badInstructions.find(linked);
  context.members = !!accounts.length || (!unavailable && !fullMembers);
  return row;
}
