// Node 24 only. Consume the same frozen inputs as the Swift debug fixtures.
// There are no URL, transaction or wallet inputs to the rehearsal.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeStoredMessage } from '@opensquadron/decode';
import { actionHeading, actionLines, proposalDescription } from '../../web/src/features/proposals/model.ts';
import { paymentReview } from '../../web/src/features/proposals/payments.ts';

const read = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');
const proposals = JSON.parse(read('../../../packages/contracts/fixtures/core/proposals.json'));
const matches = proposals.filter(p => p.index === '3');
assert.equal(matches.length, 1);
const [proposal] = matches;
assert.equal(proposal.kind, 'vault');
assert.equal(proposal.actions.length, 1);
const [action] = proposal.actions;
assert.equal(action.kind, 'token.authority');
assert.equal(action.op, 'approve');
const title = actionHeading(proposal);
const lines = actionLines(proposal, action);
assert.equal(proposalDescription(action).title, title);
assert.equal(lines.length, 3);
assert.ok(lines[0].includes('without a vote'));
assert.ok(lines[1].endsWith(action.account));
assert.ok(lines[2].endsWith(action.to));

// The checked-in web SDK examples are the inputs to the sign controller's
// two-endpoint approval/execution tests. Compare payment semantics separately
// from the platform-specific group labels.
const examples = read('../App/Features/Sign/Tests/WebPaymentExamples.swift');
const payments = ['sol', 'spl'].map((id, index) => {
  const records = [...examples.matchAll(new RegExp('static let ' + id +
    ' = Self\\(\\s*compact: "([a-zA-Z0-9+/=]+)"', 'g'))];
  assert.equal(records.length, 1);
  const compact = records[0][1];
  const bytes = Buffer.from(compact, 'base64');
  assert.equal(bytes.toString('base64'), compact);
  const { actions } = decodeStoredMessage(bytes, { encoding: 'compact' });
  const summary = paymentReview(actions);
  assert.equal(summary?.lines.length, 2);
  assert.equal(summary.destinations, 2);
  assert.equal(summary.total?.amount, ['2.001000001', '100.000001'][index]);
  assert.equal(summary.total.asset.symbol, ['SOL', 'USDC'][index]);
  const setups = actions.filter(a => a.kind === 'token.account.create').length;
  assert.equal(setups, index);
  assert.equal(actions.length, setups + 2);
  const rows = summary.lines.map(({ amount, from, to, asset }) =>
    ({ amount, from, to, mint: asset.mint, decimals: asset.decimals }));
  return { compact, setups, rows, total: summary.total.amount + ' ' + summary.total.asset.symbol };
});

process.stdout.write(JSON.stringify({
  multisig: proposal.multisig, index: proposal.index, title, lines, payments,
}) + '\n');
