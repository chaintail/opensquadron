import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import type { Router } from 'express';
import { errorHandler } from '../../core/errors.ts';

/** Exercise Express through HTTP on a private Unix socket; no TCP port is acquired. */
export async function withReadHttp<T>(router: Router, run: (get: (path: string) => Promise<{ status: number; body: unknown; headers: IncomingHttpHeaders }>) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'srv03-'));
  const socketPath = join(directory, 'http.sock');
  const app = express();
  app.use('/v1', router);
  app.use(errorHandler);
  const server = createServer(app);
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
    return await run(path => new Promise((resolve, reject) => {
      const req = request({ socketPath, path, method: 'GET' }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => { try { resolve({ status: res.statusCode!, body: JSON.parse(body), headers: res.headers }); } catch (error) { reject(error); } });
      });
      req.on('error', reject);
      req.end();
    }));
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); });
    await rmdir(directory);
  }
}
