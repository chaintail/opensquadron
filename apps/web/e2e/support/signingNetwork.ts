/**
 * Imported only by isolated browser harness entry points. Their wallets sign on a local
 * fixture chain. Simulate both networks through the actual JSON-RPC boundary so stale,
 * missing or unexpected requests still fail. Never forward fixture traffic to a host.
 */
export function installSigningNetwork(): void {
  const key = "opensquadron.settings.v1";
  const settings = JSON.parse(localStorage.getItem(key) ?? "{}");
  const rpcPrimary = "https://test-vault-a.invalid";
  const rpcSecondary = "https://test-vault-b.invalid";
  if (settings.rpcPrimary || settings.rpcSecondary) {
    if (settings.rpcPrimary !== rpcPrimary || settings.rpcSecondary !== rpcSecondary) return;
  } else {
    localStorage.setItem(key, JSON.stringify({ version: 1, network: "mainnet-beta", ...settings, rpcPrimary, rpcSecondary }));
  }
  // A page reload retains the endpoint settings but creates a new window and fetch implementation.
  const originalFetch = window.fetch.bind(window);
  window.fetch = (async (input, init) => {
    const endpoint = input instanceof Request ? input.url : String(input);
    if (![rpcPrimary, rpcSecondary].includes(endpoint)) return originalFetch(input, init);
    if (init?.method !== "POST") throw new Error("Unexpected fixture request");
    const data = JSON.parse(String(init.body));
    if (data.method !== "getGenesisHash") throw new Error("Unexpected fixture RPC method");
    return Response.json({ jsonrpc: "2.0", id: data.id, result: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" });
  }) satisfies typeof fetch;
}
