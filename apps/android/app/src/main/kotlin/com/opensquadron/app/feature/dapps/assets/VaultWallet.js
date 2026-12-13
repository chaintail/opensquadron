// A vault is a PDA. A proposal is never returned as a transaction signature.
// This source is also consumed by the Android browser. Keep OS transports separate.
(() => {
  "use strict";
  if (window !== window.top || location.protocol !== "https:") return;
  const apple = window.webkit?.messageHandlers?.openSquadron;
  const android = window.openSquadronNative;
  if (!apple && !android) return;
  const listeners = new Set();
  const chain = "solana:mainnet";
  const version = "1.0.0";
  const chains = Object.freeze([chain]);
  const methods = Object.freeze(["solana:signTransaction", "solana:signAndSendTransaction", "opensquadron:proposeTransaction"]);
  const supportedTransactionVersions = Object.freeze(["legacy", 0]);
  let account = null;
  let session = null;
  let busy = false;
  let generation = 0;

  function change() {
    for (const listener of listeners) {
      try { listener({ accounts: account ? [account] : [] }); } catch {}
    }
  }

  function forget() {
    generation++;
    const wasConnected = !!account;
    account = null;
    session = null;
    if (wasConnected) change();
  }

  function post(text) {
    if (apple) return apple.postMessage(text);
    return new Promise((resolve, reject) => {
      android.onmessage = (event) => {
        android.onmessage = null;
        try {
          const reply = JSON.parse(event.data);
          if (reply.error) reject(new Error(reply.error));
          else resolve(reply.payload);
        } catch { reject(new Error("Invalid browser response.")); }
      };
      android.postMessage(text);
    });
  }

  async function send(body) {
    if (busy) throw new Error("Finish the current request first.");
    busy = true;
    const ticket = generation;
    try {
      const response = await post(JSON.stringify(body));
      if (ticket !== generation) throw new Error("This page is no longer connected.");
      return response;
    } finally {
      busy = false;
    }
  }

  async function connect(options) {
    if (account) return { accounts: [account] };
    if (options?.silent) return { accounts: [] };
    const reply = await send({ action: "connect" });
    if (typeof reply?.address !== "string" || reply.publicKey?.length !== 32 || !reply.session) {
      throw new Error("The vault could not be connected.");
    }
    session = reply.session;
    const key = Uint8Array.from(reply.publicKey);
    account = Object.freeze({
      address: reply.address, get publicKey() { return key.slice(); },
      chains, features: methods, label: "OpenSquadron vault",
    });
    change();
    return { accounts: [account] };
  }

  async function disconnect() {
    // Never forget a live grant unless the native side can receive the revocation.
    if (busy) throw new Error("Finish the current request first.");
    if (!session) return;
    try { await send({ action: "disconnect", session }); } finally { forget(); }
  }

  async function proposeTransaction(...requests) {
    if (!account || !session) throw new Error("Connect the vault first.");
    if (requests.length !== 1) throw new Error("Review one vault proposal at a time.");
    const tx = requests[0];
    if (tx?.account?.address !== account.address || (tx.chain !== undefined && tx.chain !== chain)) {
      throw new Error("Select the connected vault on Solana Mainnet.");
    }
    const bytes = tx.transaction;
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 1232) {
      throw new Error("An unsigned Solana transaction of up to 1232 bytes is required.");
    }
    const result = await send({
      action: "propose", session, chain, account: account.address,
      transaction: btoa(String.fromCharCode(...bytes)),
    });
    if (!result || !["submitted", "pending"].includes(result.status) ||
        typeof result.index !== "string" || !/^[0-9]{1,20}$/.test(result.index)) {
      throw new Error("No vault proposal was confirmed.");
    }
    return Object.freeze({ status: result.status, index: result.index, proposal: result.proposal });
  }

  async function requestSignature(...requests) {
    const result = await proposeTransaction(...requests);
    const status = result.status === "submitted" ? "created" : "awaiting confirmation";
    throw new Error("Vault proposal #" + result.index + " " + status + ". No transaction was executed. Check OpenSquadron before retrying.");
  }

  const features = Object.freeze({
    "standard:connect": { version, connect },
    "standard:disconnect": { version, disconnect },
    "standard:events": {
      version,
      on(event, handler) {
        if (event !== "change" || typeof handler !== "function") throw new Error("Unsupported event");
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
    },
    "solana:signTransaction": { version, supportedTransactionVersions, signTransaction: requestSignature },
    "solana:signAndSendTransaction": { version, supportedTransactionVersions, signAndSendTransaction: requestSignature },
    "opensquadron:proposeTransaction": { version, supportedTransactionVersions, proposeTransaction },
  });
  const wallet = Object.freeze({
    version, name: "OpenSquadron", chains, features, get accounts() { return account ? [account] : []; },
    icon: "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" rx="12" fill="#0c523e"/><path d="M8 19 20 7l12 12-12-4zM8 26l12-6 12 6-12 6z" fill="#f8f6ed"/></svg>'),
  });
  function register(api) { api.register(wallet); }
  window.addEventListener("wallet-standard:app-ready", (event) => register(event.detail));
  window.addEventListener("pagehide", forget);
  window.addEventListener("opensquadron:disconnect", forget);
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
})();
