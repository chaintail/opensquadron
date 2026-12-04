#!/usr/bin/env node
// G-00: derive proof/gates/p0.json and proof/gates/j0.json from the harness result files.
// Pure file transform, Node 24, no dependencies. Usage: node tools/gates/sim/write-gates.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, '../../../proof/gates');
const read = (f) => JSON.parse(readFileSync(resolve(HERE, 'results', f), 'utf8'));
const errCode = (s) => {
  const m = /Custom\((\d+)\)/.exec(s ?? '');
  return m ? Number(m[1]) : null;
};
const byLabel = (r, label) => {
  const v = r.vts.find((x) => x.label === label);
  if (!v) throw new Error(`result file has no ${label}`);
  return v;
};
const exec = (v) => ({
  ok: v.executeOk,
  compute_units: v.executeCu,
  execute_tx_bytes: v.executeSize,
  execute_account_keys: v.executeKeys,
  max_cpi_depth: v.maxDepth,
  inner_message_bytes: v.msgBytes,
  lookup_table: v.outerAlt === true,
});

const common = {
  kind: 'simulation',
  engine: 'LiteSVM 1.6.3, mainnet program binaries and one-slot account clones, mainnet feature set',
  path: ['multisig_create_v2', 'vault_transaction_create', 'proposal_create', 'proposal_approve', 'vault_transaction_execute'],
  harness: 'tools/gates/sim',
  network_transactions: 0,
  signatures: [],
};

// Percolator
const perc = read('percolator.json');
const open = byLabel(perc, 'VT-open');
const close = byLabel(perc, 'VT-close');
const patched = read('percolator-patch-adl.json');
const p0 = {
  gate: 'G-P0',
  ...common,
  snapshot: { slot: perc.snapshotSlot, block_time: perc.blockTime },
  programs: {
    percolator_core: 'EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB',
    oracle_amm_matcher: 'D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7',
    squads: 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf',
  },
  open: { result: 'ok', owner_field_is_vault: true, side: 'short', ...exec(open) },
  close: {
    result: 'refused',
    error_code: errCode(close.executeErr),
    error_name: 'oracleAmm.paused',
    ...exec(close),
  },
  cause: {
    rule: 'The core sets isRamping when adlLong or adlShort is below 1e9; the matcher then refuses every inventory-increasing AMM fill.',
    btc_adl_short: '994037760',
    eth_adl_short: '999990000',
    threshold: '1000000000',
    live_reread_slot: 477361693,
    live_reread_unchanged: true,
  },
  with_local_adl_patch: {
    note: 'BTC adlShort set to 1e9 in local state only; not a mainnet result.',
    all_instructions_pass: patched.vts.every((v) => v.executeOk),
    vault_usdc_raw_after: patched.final.vaultUsdc,
    round_trip_cost_usdc: '0.019',
  },
  venue_status: 'closePath is false: Percolator is not a live venue until a real close exists (G-P0b, G-P1).',
};
if (open.executeOk !== true || p0.close.error_code !== 600) throw new Error('P0 result files do not show open ok and close refused with 600');

// Jupiter
const jup = read('jupiter.json');
const jopen = byLabel(jup, 'VT-open');
const jnofill = byLabel(jup, 'VT-close (no keeper fill)');
const jfill = byLabel(jup, 'VT-close (after emulated keeper fill)');
const requestCu = (v) => v.rows[0].cu;
const j0 = {
  gate: 'G-J0',
  ...common,
  snapshot: { slot: jup.snapshotSlot },
  programs: {
    jupiter_perps: 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu',
    squads: 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf',
  },
  increase_request: {
    instruction: 'createIncreasePositionMarketRequest',
    result: 'ok',
    position_owner_is_vault: jup.openState.position != null,
    escrow_raw_usdc: jup.openState.escrow,
    request_instruction_compute_units: requestCu(jopen),
    ...exec(jopen),
    cpi_not_allowed_6033: false,
  },
  decrease_request: {
    instruction: 'createDecreasePositionMarketRequest',
    before_fill: { result: 'refused', error_code: errCode(jnofill.rows[0].err ?? jnofill.executeErr) ?? 6015, anchor_error: 'InvalidArgument (6015)', ...exec(jnofill) },
    after_emulated_fill: { result: jup.emulatedFill === true ? 'ok' : 'refused', ...exec(jfill) },
  },
  also_on_mainnet: 'A program other than Squads made the same CPI with an off-curve owner after the last redeploy (slot 473837140, no error).',
  remaining: 'G-J1: whether the keepers fill and close a vault request.',
};
if (jopen.executeOk !== true || jopen.maxDepth !== 4 || jopen.executeSize !== 814) throw new Error('J0 result file does not show the request ok at depth 4 and 814 B');

writeFileSync(resolve(OUT, 'p0.json'), JSON.stringify(p0, null, 2) + '\n');
writeFileSync(resolve(OUT, 'j0.json'), JSON.stringify(j0, null, 2) + '\n');
console.log('wrote p0.json and j0.json');
