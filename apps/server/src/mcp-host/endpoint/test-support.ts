/** Private proof instruments; never imported by the production endpoint. */
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { mkdtemp, rmdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { Router } from 'express';
import { TOOL_NAMES } from '@opensquadron/contracts/agentic';
import type { ToolHandlers } from '@opensquadron/mcp';

export const contractTreasury = JSON.parse(await readFile(new URL('../../../../../packages/contracts/fixtures/agentic/card-treasury.json', import.meta.url), 'utf8'));

/** Unexercised dependencies throw; a proof never substitutes made-up results for a service call. */
export function proofHandlers(overrides: Partial<ToolHandlers> = {}): ToolHandlers {
  return { ...Object.fromEntries(TOOL_NAMES.map(name => [name, async () => { throw new Error('Outside this proof'); }])), ...overrides } as ToolHandlers;
}
export interface HttpResult { status: number; headers: IncomingHttpHeaders; body: any }
export type Send = (body?: unknown, options?: { method?: string; headers?: Record<string, string>; raw?: string }) => Promise<HttpResult>;

/** HTTP bytes over a Unix socket; no TCP port is acquired. */
export async function withEndpoint<T>(router: Router, run: (send: Send) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'mcp01-'));
  const socketPath = join(directory, 'http.sock');
  const app = express();
  app.use(router);
  const server = createServer(app);
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
    return await run((body, options = {}) => new Promise((resolve, reject) => {
      const req = request({ socketPath, path: '/mcp', method: options.method ?? 'POST', headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer proof-token', 'MCP-Protocol-Version': '2025-11-25', ...options.headers,
      } }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          try { resolve({ status: res.statusCode!, headers: res.headers, body: text ? JSON.parse(text) : null }); }
          catch (error) { reject(error); }
        });
      });
      req.setTimeout(10_000, () => req.destroy(new Error('Proof request timed out')));
      req.on('error', reject);
      req.end(options.raw ?? (body === undefined ? undefined : JSON.stringify(body)));
    }));
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); });
    await rmdir(directory);
  }
}
