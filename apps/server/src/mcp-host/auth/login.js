// Wallet Standard discovery; all requests and scripts remain on this origin.
const main = document.querySelector("main");
const select = document.querySelector("#wallet");
const button = document.querySelector("#connect");
const cancel = document.querySelector("#cancel");
const address = document.querySelector("#multisig");
const status = document.querySelector("#status");
const wallets = [];
let attempt = 0;
let busy = false;
const missing = "Open this page in a Solana wallet browser or enable a compatible wallet, then reload.";
function updateWallets() {
  if (busy) return;
  const found = wallets.some(Boolean);
  button.disabled = !found;
  if (!found) status.textContent = missing;
  else if (status.textContent === missing) status.textContent = "";
}
const api = Object.freeze({ register(...registered) {
  for (const wallet of registered) {
    if (wallets.includes(wallet) || !wallet.features["standard:connect"]
      || !(wallet.features["solana:signIn"] || wallet.features["solana:signMessage"])) continue;
    wallets.push(wallet);
    const option = document.createElement("option");
    option.value = String(wallets.length - 1); option.textContent = wallet.name; select.append(option);
  }
  updateWallets();
  return () => {
    for (const wallet of registered) {
      const index = wallets.indexOf(wallet);
      if (index >= 0) { wallets[index] = null; select.querySelector(`option[value="${index}"]`)?.remove(); }
    }
    updateWallets();
  };
} });
window.addEventListener("wallet-standard:register-wallet", event => event.detail(api));
class AppReadyEvent extends Event { get detail() { return api; } }
window.dispatchEvent(new AppReadyEvent("wallet-standard:app-ready"));
updateWallets();

function base58(bytes) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let result = "";
  while (value > 0n) { result = alphabet[Number(value % 58n)] + result; value /= 58n; }
  for (const byte of bytes) { if (byte !== 0) break; result = `1${result}`; }
  return result;
}

// Only first-party copy goes into the document. Wallet exceptions can include
// arbitrary provider details, links and private data.
class Notice extends Error {}
function explain(error, fallback) {
  status.textContent = error instanceof Notice ? error.message : fallback;
}

async function post(part, data) {
  const response = await fetch(`/oauth/interaction/${encodeURIComponent(main.dataset.uid)}/${part}`, {
    method: "POST", credentials: "same-origin", redirect: "error", headers: { "content-type": "application/json" },
    body: JSON.stringify({ csrf: main.dataset.csrf, ...data }),
  });
  const body = await response.json();
  if (response.ok) return body;
  if (body.error === "insufficient_scope") throw new Notice("Proposals need an active agent that can only propose. Reconnect from the app with Read access.");
  if (body.error === "temporarily_unavailable") throw new Notice("We couldn’t verify membership. Try again shortly.");
  if (response.status === 429) throw new Notice("Too many attempts. Wait a minute before trying again.");
  if (body.error_description === "Your wallet is not a member of this squadron.") throw new Notice("Choose a member wallet or check the squadron address.");
  if (body.error_description === "A squadron address is required.") throw new Notice("Check the squadron address and try again.");
  if (response.status === 401) throw new Notice("The signed message didn’t match. Check the wallet and try again.");
  throw new Notice("This request is no longer valid. Close this page and reconnect from the app.");
}

function lock(locked) {
  busy = locked;
  select.disabled = address.disabled = button.disabled = locked;
  if (!locked) {
    cancel.disabled = false;
    updateWallets();
  }
}

async function complete(data) {
  cancel.disabled = true;
  const result = await post("complete", data);
  const target = new URL(result.redirect, location.origin);
  if (target.origin !== location.origin || !target.pathname.startsWith("/oauth/authorize/")) {
    throw new Notice("Couldn’t return to the app. Close this page and check AI apps in OpenSquadron.");
  }
  location.assign(target.href);
}

cancel.addEventListener("click", async () => {
  ++attempt;
  lock(true);
  status.textContent = "Cancelling…";
  try { await complete({ decision: "deny" }); }
  catch (error) {
    lock(false);
    explain(error, "Couldn’t return to the app. Close this page or try cancelling again.");
  }
});

button.addEventListener("click", async () => {
  const wallet = wallets[Number(select.value)];
  if (!wallet) { status.textContent = missing; return; }
  const multisig = address.value.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(multisig)) {
    status.textContent = "Enter a valid squadron address.";
    address.focus();
    return;
  }
  const current = ++attempt;
  lock(true);
  status.textContent = "Connect your wallet to continue.";
  let submitting = false;
  try {
    const connected = await wallet.features["standard:connect"].connect();
    if (current !== attempt) return;
    const account = connected.accounts.find(account => account.chains.some(chain => chain.startsWith("solana:")));
    if (!account) throw new Notice("Choose a Solana account in your wallet.");
    const challenge = await post("challenge", { address: account.address, multisig });
    if (current !== attempt) return;
    status.textContent = "Review the connection permissions in your wallet.";
    let output;
    if (wallet.features["solana:signIn"]) [output] = await wallet.features["solana:signIn"].signIn(challenge.input);
    else [output] = await wallet.features["solana:signMessage"].signMessage({ account, message: new TextEncoder().encode(challenge.message) });
    if (current !== attempt) return;
    const proof = {
      address: output.account?.address ?? account.address, message: new TextDecoder("utf-8", { fatal: true }).decode(output.signedMessage), signature: base58(output.signature),
    };
    submitting = true;
    status.textContent = "Finishing sign-in…";
    await complete({ proof });
  } catch (error) {
    if (current !== attempt) return;
    lock(false);
    explain(error, submitting
      ? "Couldn’t confirm the result. Check AI apps in OpenSquadron before reconnecting."
      : "Sign-in didn’t finish. Try again or cancel to return to the app.");
  }
});
