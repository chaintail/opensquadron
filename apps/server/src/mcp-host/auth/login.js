// Wallet Standard discovery; all requests and scripts remain on this origin.
const main = document.querySelector("main");
const select = document.querySelector("#wallet");
const button = document.querySelector("#connect");
const status = document.querySelector("#status");
const wallets = [];
const api = Object.freeze({ register(...registered) {
  for (const wallet of registered) {
    if (wallets.includes(wallet) || !wallet.features["standard:connect"]
      || !(wallet.features["solana:signIn"] || wallet.features["solana:signMessage"])) continue;
    wallets.push(wallet);
    const option = document.createElement("option");
    option.value = String(wallets.length - 1); option.textContent = wallet.name; select.append(option);
  }
  return () => {
    for (const wallet of registered) {
      const index = wallets.indexOf(wallet);
      if (index >= 0) { wallets[index] = null; select.querySelector(`option[value="${index}"]`)?.remove(); }
    }
  };
} });
window.addEventListener("wallet-standard:register-wallet", event => event.detail(api));
class AppReadyEvent extends Event { get detail() { return api; } }
window.dispatchEvent(new AppReadyEvent("wallet-standard:app-ready"));

function base58(bytes) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let result = "";
  while (value > 0n) { result = alphabet[Number(value % 58n)] + result; value /= 58n; }
  for (const byte of bytes) { if (byte !== 0) break; result = `1${result}`; }
  return result;
}

async function post(part, data) {
  const response = await fetch(`/oauth/interaction/${encodeURIComponent(main.dataset.uid)}/${part}`, {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
    body: JSON.stringify({ csrf: main.dataset.csrf, ...data }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error_description || "The wallet connection could not be completed.");
  return body;
}

button.addEventListener("click", async () => {
  button.disabled = true; status.textContent = "Connect your wallet to continue.";
  try {
    const wallet = wallets[Number(select.value)];
    if (!wallet) throw new Error("Open a Solana wallet that supports Wallet Standard, then reload this page.");
    const connected = await wallet.features["standard:connect"].connect();
    const account = connected.accounts.find(account => account.chains.some(chain => chain.startsWith("solana:")));
    if (!account) throw new Error("Choose a Solana account in your wallet.");
    const challenge = await post("challenge", { address: account.address, multisig: document.querySelector("#multisig").value.trim() });
    status.textContent = "Review the connection permissions in your wallet.";
    let output;
    if (wallet.features["solana:signIn"]) [output] = await wallet.features["solana:signIn"].signIn(challenge.input);
    else [output] = await wallet.features["solana:signMessage"].signMessage({ account, message: new TextEncoder().encode(challenge.message) });
    const result = await post("complete", { proof: {
      address: output.account?.address ?? account.address, message: new TextDecoder("utf-8", { fatal: true }).decode(output.signedMessage), signature: base58(output.signature),
    } });
    const target = new URL(result.redirect, location.origin);
    if (target.origin !== location.origin) throw new Error("The connection returned an invalid redirect.");
    location.assign(target.href);
  } catch (error) { status.textContent = error.message || "The wallet connection could not be completed."; }
  finally { button.disabled = false; }
});
