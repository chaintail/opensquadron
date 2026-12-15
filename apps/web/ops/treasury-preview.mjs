// Local walkthrough. Forward only the public reads used by the two treasury views.
// Keep credentials, wallet operations and sign-in requests off the relay.
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const host = "127.0.0.1";
const port = 5197;
const origin = `http://${host}:${port}`;
const hosted = "https://app.opensquadron.com";
const methods = new Set(["getAccountInfo", "getMultipleAccounts", "getTokenAccountsByOwner"]);
const market = new Map([["/v1/market/prices", "mints"], ["/v1/market/pools", "mint"]]);

async function relay(req, res, next) {
  if (!req.url?.startsWith("/v1/")) return next();
  const stop = status => { res.writeHead(status); res.end(); };
  if (req.headers.host !== `${host}:${port}` ||
      (req.headers.origin && req.headers.origin !== origin) ||
      (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) return stop(403);
  try {
    const local = new URL(req.url, origin);
    const url = new URL(local.pathname, hosted);
    const key = market.get(local.pathname);
    let body;
    if (req.method === "GET" && key) {
      const value = local.searchParams.get(key);
      if (!value || value.length > 5000 || !/^[a-zA-Z0-9,]+$/.test(value)) return stop(400);
      url.searchParams.set(key, value);
    } else if (req.method === "POST" && local.pathname === "/v1/rpc") {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16384) return stop(413);
        chunks.push(chunk);
      }
      const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!methods.has(request?.method) || !Array.isArray(request.params)) return stop(403);
      body = JSON.stringify({jsonrpc: "2.0", id: request.id, method: request.method, params: request.params});
    } else return stop(404);
    const response = await fetch(url, {
      method: req.method, body, redirect: "error", signal: AbortSignal.timeout(8000),
      headers: body ? { "Content-Type": "application/json" } : {},
    });
    const data = await response.json();
    res.writeHead(response.status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(data));
  } catch (error) {
    stop(error instanceof SyntaxError ? 400 : 502);
  }
}

const app = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)),
  envDir: false,
  define: { "import.meta.env.VITE_SERVER_URL": JSON.stringify(origin) },
  server: { host, port, strictPort: true, cors: false },
  plugins: [{name: "treasury-public-reads", configureServer(server) { server.middlewares.use(relay); }}],
});
await app.listen();
console.log(`Treasury agent: ${origin}/agent\nTreasury Brief: ${origin}/intelligence`);
