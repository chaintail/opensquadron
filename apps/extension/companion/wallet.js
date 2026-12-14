// Main world, offering Wallet Standard discovery only in the site the user approved.
// The private signer is never connected to this page. A proposal is not a signature.
(() => {
  "use strict";
  if (top !== self || location.protocol !== "https:") return;
  const origin = location.origin;
  const version = "1.0.0";
  const chains = Object.freeze(["solana:mainnet"]);
  const methods = Object.freeze(["solana:signTransaction", "solana:signAndSendTransaction", "opensquadron:proposeTransaction"]);
  const supportedTransactionVersions = Object.freeze(["legacy", 0]);
  const listeners = new Set();
  let account = null;
  let request = null;
  let closed = false;
  function change() {
    for (const listener of listeners) {
      try { listener({ accounts: account ? [account] : [] }); } catch {}
    }
  }
  function post(value) {
    window.postMessage({ ...value, channel: "opensquadron.to-companion.v1" }, origin);
  }
  function forget() {
    if (closed) return;
    closed = true;
    account = null;
    request?.reject(new Error("The connection ended. Check OpenSquadron before trying again."));
    request = null;
    window.removeEventListener("message", receive);
    window.removeEventListener("wallet-standard:app-ready", ready);
    change();
  }
  function receive(event) {
    if (closed || event.source !== window || event.origin !== origin || event.data?.channel !== "opensquadron.from-companion.v1") return;
    const reply = event.data;
    if (reply.kind === "closed") { forget(); return; }
    if (!request || reply.kind !== "response" || reply.id !== request.id) return;
    const slot = request;
    request = null;
    if (typeof reply.error === "string") slot.reject(new Error(reply.error));
    else slot.resolve(reply.result);
  }
  async function send(value) {
    if (closed) throw new Error("Start a new connection in OpenSquadron.");
    if (request) throw new Error("Finish the current vault request first.");
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      request = { id, resolve, reject };
      post({ ...value, id });
    });
  }
  async function connect(options) {
    if (account) return { accounts: [account] };
    if (options?.silent) return { accounts: [] };
    const grant = await send({ kind: "connect" });
    if (closed || !grant || typeof grant.address !== "string" || grant.publicKey?.length !== 32) {
      throw new Error("The vault could not be connected.");
    }
    const key = Uint8Array.from(grant.publicKey);
    account = Object.freeze({
      address: grant.address, get publicKey() { return key.slice(); }, chains,
      features: methods, label: "OpenSquadron vault",
    });
    change();
    return { accounts: [account] };
  }
  async function disconnect() {
    if (!closed) post({ kind: "disconnect" });
    forget();
  }
  async function proposeTransaction(...requests) {
    if (!account) throw new Error("Connect a vault first.");
    if (requests.length !== 1) throw new Error("Review one vault request at a time.");
    const [tx] = requests;
    if (tx?.account !== account || (tx.chain !== undefined && tx.chain !== chains[0])) {
      throw new Error("Select the connected mainnet vault.");
    }
    const bytes = tx.transaction;
    if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 1232) throw new Error("Use one unsigned Solana transaction.");
    const reply = await send({
      kind: "propose", address: account.address, chain: chains[0], transaction: btoa(String.fromCharCode(...bytes)),
    });
    if (!reply || !["submitted", "pending"].includes(reply.status) || !/^[1-9]\d{0,19}$/.test(reply.index)) {
      throw new Error("Check the proposal in OpenSquadron.");
    }
    return [{ status: reply.status, index: reply.index }];
  }
  async function requestSignature(...args) {
    const [result] = await proposeTransaction(...args);
    const status = result.status === "submitted" ? "created" : "awaiting confirmation";
    throw new Error("Vault proposal #" + result.index + " " + status + ". No transaction was executed. Check OpenSquadron before retrying.");
  }
  const features = Object.freeze({
    "standard:connect": { version, connect },
    "standard:disconnect": { version, disconnect },
    "standard:events": { version, on(event, handler) {
      if (event !== "change" || typeof handler !== "function") throw new Error("Unsupported event");
      listeners.add(handler);
      return () => listeners.delete(handler);
    } },
    "solana:signTransaction": { version, supportedTransactionVersions, signTransaction: requestSignature },
    "solana:signAndSendTransaction": { version, supportedTransactionVersions, signAndSendTransaction: requestSignature },
    "opensquadron:proposeTransaction": { version, supportedTransactionVersions, proposeTransaction },
  });
  const wallet = Object.freeze({
    version, name: "OpenSquadron", chains, features, get accounts() { return account ? [account] : []; },
    icon: "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" rx="12" fill="#0c523e"/><path d="M8 19 20 7l12 12-12-4zM8 26l12-6 12 6-12 6z" fill="#f8f6ed"/></svg>'),
  });
  function register(api) { if (!closed && typeof api?.register === "function") api.register(wallet); }
  function ready(event) { register(event.detail); }
  window.addEventListener("message", receive);
  window.addEventListener("pagehide", forget, { once: true });
  window.addEventListener("wallet-standard:app-ready", ready);
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
})();
