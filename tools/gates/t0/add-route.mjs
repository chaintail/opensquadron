// Insert exactly one ingress rule before the catch-all of a cloudflared config file.
// Every existing byte is kept: the output is the input with one block spliced in
// directly before the final "- service: http_status:..." line.
// Usage: node add-route.mjs <in.yml> <out.yml> <hostname> <port>
import { readFileSync, writeFileSync } from 'node:fs';

export function addRoute(text, hostname, port) {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(hostname)) throw new Error(`bad hostname ${hostname}`);
  if (!Number.isInteger(port) || port <= 20000 || port > 65535) throw new Error(`bad port ${port}`);
  if (text.includes(`hostname: ${hostname}\n`)) throw new Error(`${hostname} is already routed`);
  const lines = text.split('\n');
  let last = lines.length - 1;
  while (last >= 0 && lines[last].trim() === '') last--;
  if (!/^- service: http_status:\d+\s*$/.test(lines[last] ?? '')) throw new Error('last ingress rule is not a catch-all');
  const offset = lines.slice(0, last).reduce((sum, line) => sum + line.length + 1, 0);
  const block = `- hostname: ${hostname}\n  service: http://127.0.0.1:${port}\n`;
  const out = text.slice(0, offset) + block + text.slice(offset);
  if (out.slice(0, offset) !== text.slice(0, offset) || out.slice(offset + block.length) !== text.slice(offset)) {
    throw new Error('splice check failed');
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [input, output, hostname, port] = process.argv.slice(2);
  if (!input || !output || !hostname || !port) {
    console.error('usage: node add-route.mjs <in.yml> <out.yml> <hostname> <port>');
    process.exit(2);
  }
  writeFileSync(output, addRoute(readFileSync(input, 'utf8'), hostname, Number.parseInt(port, 10)));
  console.log(`wrote ${output}`);
}
