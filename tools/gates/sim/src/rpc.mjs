// Minimal read-only JSON-RPC client for the public mainnet endpoint. Read methods only; no send path exists here.
const RPC = process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com";
const READ_ONLY = new Set(["getAccountInfo", "getMultipleAccounts", "getBlockTime", "getSlot", "getProgramAccounts", "getSignaturesForAddress", "getTransaction"]);

export async function rpc(method, params) {
  if (!READ_ONLY.has(method)) throw new Error(`rpc: method ${method} not allowed (read-only client)`);
  let delay = 2000;
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (res.status === 429 || res.status >= 500) {
      process.stderr.write(`rpc ${method}: HTTP ${res.status}, backing off ${delay} ms\n`);
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
      continue;
    }
    const j = await res.json();
    if (j.error) throw new Error(`rpc ${method}: ${JSON.stringify(j.error)}`);
    return j.result;
  }
  throw new Error(`rpc ${method}: gave up after retries`);
}
