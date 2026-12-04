import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addRoute } from './add-route.mjs';

const base = 'tunnel: x\ningress:\n- hostname: a.example.com\n  service: http://127.0.0.1:1\n- service: http_status:404\n';

test('inserts one rule directly before the catch-all and keeps every other byte', () => {
  const out = addRoute(base, 'b.example.com', 27461);
  assert.equal(out, base.replace('- service: http_status:404', '- hostname: b.example.com\n  service: http://127.0.0.1:27461\n- service: http_status:404'));
  assert.equal(out.length - base.length, '- hostname: b.example.com\n  service: http://127.0.0.1:27461\n'.length);
});

test('refuses a hostname that is already routed', () => {
  assert.throws(() => addRoute(base, 'a.example.com', 27461), /already routed/);
});

test('refuses a file whose last rule is not a catch-all', () => {
  assert.throws(() => addRoute('ingress:\n- hostname: a.example.com\n  service: http://127.0.0.1:1\n', 'b.example.com', 27461), /catch-all/);
});

test('refuses ports at or below 20000', () => {
  assert.throws(() => addRoute(base, 'b.example.com', 8080), /bad port/);
});
