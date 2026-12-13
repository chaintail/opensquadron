/**
 * Runs only inside the network-disabled scratch image. Never open a TCP listener.
 * The API uses the normal server entry. The static side implements only asset reads and the health proxy.
 */
import { createServer, request } from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";

const api = "/sockets/server.sock";
const web = "/sockets/web.sock";
const media = { ".js": "text/javascript", ".html": "text/html", ".css": "text/css", ".woff2": "font/woff2",
  ".png": "image/png", ".svg": "image/svg+xml", ".map": "application/json" };

function proxy(res) {
  const upstream = request({ socketPath: api, path: "/v1/health", timeout: 2000 }, answer => {
    res.writeHead(answer.statusCode, { "content-type": answer.headers["content-type"] ?? "text/plain" });
    answer.pipe(res);
  });
  upstream.on("timeout", () => upstream.destroy());
  upstream.on("error", () => { res.writeHead(503); res.end(); });
  upstream.end();
}

async function staticApp() {
  const listener = createServer(async (req, res) => {
    if (req.method === "GET") {
      if (req.url === "/v1/health") return proxy(res);
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end("ok");
      }
      const path = req.url === "/" ? "/index.html" : req.url;
      if (/^\/(?:index\.html|boot\.js|app-icon-512\.png|assets\/[\w.-]+)$/.test(path) && media[extname(path)]) {
        try {
          const data = await readFile("/osq/www" + path);
          res.writeHead(200, { "content-type": media[extname(path)], "content-length": data.length });
          return res.end(data);
        } catch { /* missing asset */ }
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(web, resolve);
  });
  return { close: () => new Promise(resolve => listener.close(resolve)) };
}

async function apiApp() {
  const { startServer, loadConfig } = await import("./apps/server/src/core/index.ts");
  const config = loadConfig({
    HOST: "127.0.0.1", PORT: "1", DATABASE_PATH: "/state/opensquadron.sqlite",
    SIWS_ORIGIN: "https://app.invalid", SIWS_CHAIN_ID: "localnet", RPC_URL: "https://rpc.invalid",
  });
  const fetcher = async () => { throw Error("offline"); };
  return startServer(config, { socketPath: api, fetcher,
    agent: { env: { READ_RPC_SECONDARY: "https://secondary.invalid" }, fetcher } });
}

async function main() {
  if (!process.versions.node.startsWith("24.")) throw Error("runtime");
  if (process.argv[2] !== "server" && process.argv[2] !== "web") throw Error("role");
  const runtime = await (process.argv[2] === "server" ? apiApp() : staticApp());
  const finish = () => void runtime.close().then(() => process.exit(0), () => process.exit(1));
  process.once("SIGTERM", finish);
  process.once("SIGINT", finish);
  setTimeout(finish, 180_000).unref();
}

main().catch(() => { console.error("Local rehearsal service failed to start."); process.exit(1); });
