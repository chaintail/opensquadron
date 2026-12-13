/** Hosted Read → real widget → editable wallet review. Never press the proposal hold. */
import assert from 'node:assert/strict';
import { DraftCardSchema } from '@opensquadron/contracts/agentic';
import { renderCard } from './card.mjs';
import { buyMint, multisig, recipient, swap, transfer, vault } from './ledger.mjs';
import { configureWeb, restrictBrowser } from './browser.mjs';

const text = async locator => (await locator.innerText()).replace(/\s+/g, ' ').trim();
const unit = transfer.amount + ' SOL';
const root = '/s/' + multisig;
const tool = args => 'sellMint' in args ? 'draft_swap' : 'draft_transfer';

async function request({ app, fixture, remote, stats }, args) {
  const name = tool(args);
  const start = fixture.now();
  const reply = await app.callTool({ name, arguments: args });
  assert.ok(!reply.isError && reply.structuredContent);
  const card = DraftCardSchema.parse(reply.structuredContent);
  assert.deepEqual(card.request, { tool: name, args });
  assert.ok(card.multisig === multisig && card.vaultIndex === 0 && card.submitWith === 'wallet');
  assert.ok(card.observedAt >= start && card.observedAt <= fixture.now() && card.expiresAt === card.observedAt + 300_000);
  assert.equal(card.simulation, undefined);
  assert.equal(card.verdict, 'review');
  assert.ok(card.findings.some(f => f.check === 'wallet.review'));
  const code = reply._meta?.['opensquadron/confirmCode'];
  assert.ok(code && reply._meta['opensquadron/draftId'] === card.draftId && reply._meta['opensquadron/expiresAt'] === card.expiresAt);
  remote.secrets.add(code);
  const visible = JSON.stringify([reply.content, reply.structuredContent]);
  for (const value of remote.secrets) assert.ok(!visible.includes(value));
  const target = new URL(card.link);
  assert.ok(target.origin === fixture.origin && target.pathname === root + '/draft' && !target.search);
  const decoded = /^#d=([A-Za-z0-9_-]+)&expiresAt=([0-9]+)$/.exec(target.hash);
  assert.ok(decoded && decoded[2] === String(card.expiresAt));
  assert.deepEqual(JSON.parse(Buffer.from(decoded[1], 'base64url')), { tool: name, args });
  stats.private.add(decoded[1]);
  stats.private.add(code);
  if (name === 'draft_transfer') {
    assert.equal(card.actions.length, 2);
    const [send, note] = card.actions;
    assert.ok(send.kind === 'transfer' && send.from === vault && send.to === recipient && send.amount === transfer.amount);
    assert.ok(send.asset.mint === 'SOL' && send.asset.decimals === 9 && note.kind === 'memo' && note.detail === transfer.memo);
  } else {
    assert.equal(card.actions.length, 0);
    assert.ok(card.findings.some(f => f.check === 'swap.quote' && f.inputs.maxSlippageBps === String(args.maxSlippageBps ?? 50)));
  }
  return { card, reply };
}

async function fromCard(env, args, expectedLimit) {
  const { browser, app } = env;
  const { card, reply } = await request(env, args);
  const descriptor = (await app.listTools()).tools.find(t => t.name === tool(args));
  const uri = descriptor._meta.ui.resourceUri;
  assert.ok(descriptor._meta.ui.visibility.includes('model') && uri === 'ui://opensquadron/draft.html');
  const { contents } = await app.readResource({ uri });
  assert.ok(contents.length === 1 && contents[0].uri === uri);
  assert.deepEqual(contents[0]._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
  const { opened } = await renderCard(browser, contents[0], card, {
    reply,
    async inspect(frame) {
      const view = frame.getByTestId('c4');
      const body = frame.getByTestId('c4-actions');
      const label = await text(frame.getByTestId('c4-title'));
      const badge = view.locator('.vault');
      assert.ok(await badge.isVisible() && await badge.textContent() === 'Vault 0');
      assert.equal(await text(frame.getByTestId('c4-sim-tag')), 'Not simulated');
      if (tool(args) === 'draft_transfer') {
        assert.ok(label.includes(unit));
        for (const details of await body.locator('details').all()) {
          if (!await details.evaluate(el => el.open)) await details.locator('summary').press('Enter');
        }
        const visible = await text(body);
        assert.ok(visible.includes(unit) && visible.includes('To ' + recipient) && visible.includes('From ' + vault));
        assert.ok(visible.includes(transfer.memo) && visible.includes('Decimals 9'));
      } else {
        assert.equal(await text(frame.getByTestId('c4-slippage')), 'Max slippage ' + expectedLimit);
        assert.ok(label.includes(swap.sellAmount + ' SOL'));
        assert.ok((await text(body)).includes(buyMint.slice(0, 4) + '…' + buyMint.slice(-4)));
        assert.ok((await text(body)).includes('fresh quote'));
      }
      assert.ok(!(await view.innerHTML()).includes(reply._meta['opensquadron/confirmCode']));
    },
  });
  assert.ok(opened === card.link);
  return opened;
}

async function swapChecks(page, env) {
  const { fixture, stage, stats, pass } = env;
  const omitted = { ...swap };
  delete omitted.maxSlippageBps;
  const limits = [];
  for (const [args, bps, display] of [
    [swap, 45, '0.45%'], [{ ...swap, maxSlippageBps: 0 }, 0, '0.00%'], [omitted, 50, '0.50% (default)'],
  ]) {
    stage('swap card ' + display);
    const link = await fromCard(env, args, display);
    limits.push(bps);
    assert.deepEqual(fixture.chain.quoteLimits, limits);
    stage('swap preview ' + display);
    await page.bringToFront();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(link);
    const section = page.getByTestId('swap-draft');
    const apply = section.getByRole('button', { name: 'Use these details' });
    await apply.waitFor();
    assert.ok(page.url() === link.replace('/draft#', '/swap#'));
    const terms = await text(section);
    for (const value of ['0.25 SOL', 'USDC', display, buyMint, multisig, vault, 'fresh quote']) assert.ok(terms.includes(value));
    assert.equal(stats.quoteLimits.length, limits.length - 1);
    await privatePage(page, stats);
    stage('swap consent and fresh quote ' + display);
    stats.expectedLimit = bps;
    try {
      await apply.press('Enter');
      const active = page.getByRole('radio', { checked: true });
      await active.waitFor();
      assert.equal(await active.inputValue(), String(bps));
      assert.ok((await text(page.locator('.swap-slippage input:checked + span'))).includes(display.split(' ')[0]));
      assert.equal(await page.getByRole('textbox', { name: 'You sell' }).inputValue(), swap.sellAmount);
      assert.ok(page.url() === fixture.origin + root + '/swap');
      await page.getByText('No quote for this pair, amount and slippage limit.', { exact: true }).waitFor();
      assert.deepEqual(stats.quoteLimits, limits.map(String));
      assert.equal(await page.getByTestId('swap-review').count() + await page.getByTestId('swap-hold').count(), 0);
      await privatePage(page, stats);
    } finally { stats.expectedLimit = undefined; }
  }
  pass('three hosted swaps, including zero and omitted limit, same exact terms on card, phone, and intercepted request after consent');
  pass('local provider refusal starts no hold and never retries under different terms');
}

async function unsupported({ app, fixture, stage, pass }) {
  stage('unsupported hosted requests');
  const { counts } = fixture.chain;
  const before = { ...counts };
  for (const [args, word] of [
    [{ ...swap, maxSlippageBps: 201 }, '200 whole basis points'],
    [{ ...swap, maxSlippageBps: 500 }, '200 whole basis points'],
    [{ ...transfer, memo: 'Z'.repeat(65) }, '64 characters'],
    [{ ...transfer, memo: ' ' + transfer.memo }, '64 characters'],
    [{ ...transfer, memo: 'line\u2028break' }, '64 characters'],
  ]) {
    const denied = await app.callTool({ name: tool(args), arguments: args });
    assert.ok(denied.isError && !denied.structuredContent && !denied._meta);
    const label = JSON.stringify(denied.content);
    assert.ok(label.includes(word) && !label.includes('#d=') && !label.includes(multisig) &&
      !label.includes(recipient) && !label.includes('ZZZ') && !label.includes(transfer.memo) && !label.includes('break'));
  }
  assert.deepEqual(counts, before);
  pass('two unsupported limits and three incompatible memos refused before provider work, without draft or private input echo');
}

async function privatePage(page, stats) {
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state, document.cookie]));
  for (const value of [...stats.private, transfer.memo, 'expiresAt=', '#d=']) assert.ok(!stored.includes(value));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1 && window.__refusalInstalled));
}

async function preview(page, opened, stats) {
  await page.goto(opened);
  const copy = page.getByTestId('s07-use-draft');
  await copy.and(page.locator(':enabled')).waitFor();
  const label = await text(page.getByTestId('s07-draft'));
  assert.ok(page.url() === opened.replace('/draft#', '/send#'));
  assert.ok(label.includes('Anyone can create this link.') && label.includes('Squadron · Mainnet') && label.includes('From Vault 0'));
  for (const term of [unit, multisig, recipient, vault, transfer.memo]) assert.ok(label.includes(term));
  assert.equal(await page.getByTestId('s07-draft-value').textContent(), unit);
  assert.equal(await page.getByTestId('s07-recipient').count() + await page.getByRole('dialog').count(), 0);
  await privatePage(page, stats);
  return copy;
}

async function sendReview(page, opened, { fixture, stats, stage }) {
  stage('transfer preview');
  const chain = fixture.chain;
  const copy = await preview(page, opened, stats);
  assert.equal(chain.counts.vault + chain.counts.proposal, 0);
  stage('copy and simulate');
  chain.reads.clear();
  await copy.press('Enter');
  await page.getByTestId('s07-draft-copied').waitFor();
  assert.ok(page.url() === fixture.origin + root + '/send');
  for (const [field, expected] of [['recipient', recipient], ['amount', transfer.amount], ['memo', transfer.memo]]) {
    const input = page.getByTestId('s07-' + field);
    assert.ok(await input.isEditable() && await input.inputValue() === expected);
  }
  const review = page.getByTestId('s07-create');
  await review.and(page.locator(':enabled')).waitFor();
  assert.ok(chain.counts.vault > 0 && !chain.counts.proposal && !await page.getByTestId('s07-sign').count());
  assert.equal(chain.reads.size, 2);
  for (const reads of chain.reads.values()) assert.ok(reads.has(multisig) && reads.has(vault) && reads.has(recipient));
  stage('fresh proposal review');
  chain.reads.clear();
  await review.press('Enter');
  const sheet = page.getByTestId('s07-sign');
  const hold = page.getByTestId('s07-hold');
  await hold.and(page.locator(':enabled')).waitFor();
  assert.equal(await sheet.getByTestId('s07-review-recipient').count(), 1);
  const terms = await text(sheet);
  for (const value of [unit, recipient, vault, transfer.memo, 'Vault 0 · Mainnet', 'Funds move only after execution.']) {
    assert.ok(terms.includes(value));
  }
  assert.ok(chain.counts.proposal > 0 && await hold.isEnabled());
  assert.equal(chain.reads.size, 2);
  for (const reads of chain.reads.values()) assert.ok(reads.has(multisig) && reads.has(vault) && reads.has(recipient));
  chain.unchanged();
  await privatePage(page, stats);
}

export async function drafts(env) {
  const { app, context, fixture, stage, stats, who, pass } = env;
  const { chain } = fixture;
  const before = { ...who.attempts };
  stage('transfer C4');
  const opened = await fromCard(env, transfer);
  pass('Read → C4 exact transfer, full accounts, SOL precision, invoice, expiry, keyboard link at 320/390/640');
  const page = await context.newPage();
  await who.install(page, fixture);
  await page.setViewportSize({ width: 1280, height: 850 });
  try {
    await sendReview(page, opened, env);
    pass('explicit copy, editable Send, paired fresh reads and unsigned vault and proposal simulations through review');
    stage('unrelated wallet');
    await page.evaluate(() => window.__changeKey.Phantom());
    await page.getByText('This wallet cannot propose in this squadron.', { exact: false }).waitFor();
    assert.equal(await page.getByTestId('s07-hold').count() + await page.getByTestId('s07-create').count(), 0);
    pass('unrelated wallet loses the open review and cannot propose');
    await swapChecks(page, env);
    await unsupported(env);

    stage('grant and membership');
    const denied = async (name, args) => {
      const result = await app.callTool({ name, arguments: args });
      assert.ok(result.isError && !result.structuredContent && !result._meta);
    };
    const count = chain.counts.draftChecks;
    await denied('draft_transfer', { ...transfer, multisig: recipient });
    await denied('draft_transfer', { ...transfer, vaultIndex: 1 });
    chain.membership(false);
    try {
      await denied('get_treasury', { multisig });
      await denied('draft_transfer', transfer);
      await denied('draft_swap', swap);
      assert.equal(chain.counts.draftChecks, count);
      const copy = await preview(page, opened, stats);
      await copy.click();
      await page.getByText('This wallet cannot propose in this squadron.', { exact: false }).waitFor();
      assert.equal(await page.getByTestId('s07-create').count(), 0);
    } finally { chain.membership(true); }
    pass('unconsented treasury and wrong vault denied, removed member loses new reads, drafts and proposal review');
    assert.deepEqual(who.attempts, before);
    assert.equal(stats.rejected, 0);
  } finally { await page.close(); }
}

/** The copied link contains proposed fields, never a grant. Keep the exact original link for the deadline check. */
export async function beforeRemoval(env) {
  const { card } = await request(env, transfer);
  return card;
}

export async function afterRemoval({ browser, fixture, remote, stats, who, stage, pass }, card) {
  stage('access token after removal');
  const attempts = { ...who.attempts };
  const counts = { ...fixture.chain.counts };
  assert.ok(fixture.grants() === 0 && fixture.now() < card.expiresAt);
  for (const [name, args] of [['get_treasury', { multisig }], ['draft_transfer', transfer], ['draft_swap', swap]]) {
    // Bypass automatic client refresh to prove the access token itself was revoked.
    const response = await fixture.fetch(fixture.origin + '/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + remote.tokens.access_token, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'invalid_token' });
  }
  pass('removed Read access token cannot read a treasury or request transfer or swap drafts');
  stage('previously shared link');
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 }, serviceWorkers: 'block' });
  try {
    const isolated = await restrictBrowser(context, fixture);
    isolated.private = new Set([...stats.private, ...remote.secrets, ...stats.tokens, ...who.proofs]);
    const page = await context.newPage();
    await configureWeb(page, fixture);
    await who.install(page, fixture);
    await page.clock.setFixedTime(new Date(card.expiresAt - 1));
    await preview(page, card.link, isolated);
    stage('fragment expiry');
    await page.clock.setFixedTime(new Date(card.expiresAt));
    const stopped = page.getByTestId('s07-draft-stop');
    await stopped.waitFor();
    assert.ok((await text(stopped)).includes('expired'));
    assert.equal(await page.getByTestId('s07-use-draft').count(), 0);
    await page.goto(card.link);
    const invalid = page.getByTestId('draft-unavailable');
    await invalid.waitFor();
    assert.ok((await text(invalid)).includes('Nothing was submitted.'));
    assert.ok(page.url() === fixture.origin + root + '/draft');
    await privatePage(page, isolated);
    assert.ok(!isolated.rejected && !isolated.sessions && !isolated.tokens.size && !isolated.quoteLimits.length);
    assert.deepEqual(fixture.chain.counts, counts);
    assert.deepEqual(who.attempts, attempts);
    assert.equal(fixture.grants(), 0);
    pass('earlier five-minute link previews without a grant until its original expiry, then closes in place and on reopen');
  } finally { await context.close(); }
}
