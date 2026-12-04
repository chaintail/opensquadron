// Health responder for the G-T0 route probe. Binds 127.0.0.1 only.
// Usage: node tools/gates/t0/health.mjs <port>
import { createServer } from 'node:http';

const port = Number.parseInt(process.argv[2] ?? '', 10);
if (!Number.isInteger(port) || port <= 20000 || port > 65535) {
  console.error('usage: node health.mjs <port above 20000>');
  process.exit(2);
}

const server = createServer((request, response) => {
  const path = (request.url ?? '/').split('?')[0];
  if (request.method === 'GET' && (path === '/v1/health' || path === '/')) {
    const body = JSON.stringify({ status: 'ok', route: 'g-t0', read_at_utc: new Date().toISOString() });
    response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(body);
    return;
  }
  response.writeHead(404, { 'content-type': 'application/json' });
  response.end('{"status":"not_found"}');
});

server.listen(port, '127.0.0.1', () => console.log(`listening 127.0.0.1:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
