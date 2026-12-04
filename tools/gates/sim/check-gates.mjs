#!/usr/bin/env node
// G-00 acceptance check: proof/gates/p0.json and proof/gates/j0.json record the settled results,
// and both are the exact output of write-gates.mjs from the committed result files.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const GATES = resolve(dirname(fileURLToPath(import.meta.url)), '../../../proof/gates');
const load = (n) => JSON.parse(readFileSync(resolve(GATES, n), 'utf8'));
const fails = [];
const need = (cond, msg) => { if (!cond) fails.push(msg); };

const p0 = load('p0.json');
need(p0.gate === 'G-P0', 'p0.json gate id');
need(p0.open?.result === 'ok' && p0.open?.ok === true, 'p0 open is ok');
need(p0.close?.result === 'refused' && p0.close?.error_code === 600, 'p0 close is refused with 600');
need(p0.network_transactions === 0 && Array.isArray(p0.signatures) && p0.signatures.length === 0, 'p0 records no network transactions');

const j0 = load('j0.json');
need(j0.gate === 'G-J0', 'j0.json gate id');
need(j0.increase_request?.result === 'ok' && j0.increase_request?.ok === true, 'j0 increase request is ok');
need(j0.increase_request?.max_cpi_depth === 4, 'j0 depth is 4');
need(j0.increase_request?.execute_tx_bytes === 814, 'j0 execute is 814 B');
need(j0.network_transactions === 0 && j0.signatures.length === 0, 'j0 records no network transactions');

// Reproducibility: regenerate into the same place and compare bytes.
const before = [readFileSync(resolve(GATES, 'p0.json'), 'utf8'), readFileSync(resolve(GATES, 'j0.json'), 'utf8')];
execFileSync(process.execPath, [resolve(dirname(fileURLToPath(import.meta.url)), 'write-gates.mjs')], { stdio: 'ignore' });
const after = [readFileSync(resolve(GATES, 'p0.json'), 'utf8'), readFileSync(resolve(GATES, 'j0.json'), 'utf8')];
need(before[0] === after[0] && before[1] === after[1], 'gate files match the result files');

if (fails.length) { console.error('FAIL: ' + fails.join('; ')); process.exit(1); }
console.log('PASS: p0 open ok and close refused 600; j0 increase request ok, depth 4, 814 B');
