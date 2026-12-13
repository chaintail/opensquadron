import { test } from "node:test";
import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import vm from "node:vm";

const source = readFileSync(new URL("../VaultWallet.js", import.meta.url), "utf8");
const address = "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE";
const session = "2D0215E2-E7B8-47A7-A1CA-E6FC90C034C3";
const approved = { address, publicKey: Array.from({ length: 32 }, (_, i) => i), session };
const receipt = { status: "submitted", index: "7", proposal: "test proposal" };

function makeBrowser(platform = "apple", { secure = true, top = true } = {}) {
  const window = new EventTarget();
  window.top = top ? window : new EventTarget();
  const requests = [];
  let wallet;
  window.addEventListener("wallet-standard:register-wallet", e => e.detail({ register: w => { wallet = w; } }));
  let handle = msg => msg.action === "connect" ? approved : receipt;
  async function post(text) {
    const body = JSON.parse(text);
    requests.push(body);
    return await handle(body);
  }
  if (platform === "apple") window.webkit = { messageHandlers: { openSquadron: { postMessage: post } } };
  if (platform === "android") window.openSquadronNative = {
    postMessage(text) {
      const deliver = result => this.onmessage({ data: JSON.stringify(result) });
      post(text).then(payload => deliver({ payload }), error => deliver({ error: error.message }));
    },
  };
  vm.runInNewContext(source, { window, location: { protocol: secure ? "https:" : "http:" }, CustomEvent, Uint8Array, btoa });
  return { window, wallet, requests, respond: fn => { handle = fn; } };
}

test("no wallet registration in iframes, over HTTP or in an ordinary browser", () => {
  assert.equal(makeBrowser("apple", { top: false }).wallet, undefined);
  assert.equal(makeBrowser("android", { secure: false }).wallet, undefined);
  assert.equal(makeBrowser("other").wallet, undefined);
});

for (const platform of ["apple", "android"]) {
  test(platform + " · wallets register in either order, and sites see no account until explicit connection", async () => {
    const { wallet, window, requests } = makeBrowser(platform);
    let late;
    window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register: w => { late = w; } } }));
    assert.equal(late, wallet);
    assert.equal(wallet.accounts.length, 0);
    assert.equal(wallet.features["solana:signMessage"], undefined);
    assert.equal((await wallet.features["standard:connect"].connect({ silent: true })).accounts.length, 0);
    assert.equal(requests.length, 0);
    const changes = [];
    const off = wallet.features["standard:events"].on("change", event => changes.push(event.accounts.length));
    const { accounts } = await wallet.features["standard:connect"].connect();
    assert.equal(accounts[0].address, address);
    accounts[0].publicKey[0] = 127;
    assert.equal(wallet.accounts[0].publicKey[0], 0);
    assert.deepEqual(requests, [{ action: "connect" }]);
    await wallet.features["standard:disconnect"].disconnect();
    assert.deepEqual(requests[1], { action: "disconnect", session });
    assert.equal(wallet.accounts.length, 0);
    off();
    assert.deepEqual(changes, [1, 0]);
  });
  test(platform + " · proposals are never reported to an app as a signed or executed transaction", async () => {
    const { wallet, requests } = makeBrowser(platform);
    const f = wallet.features;
    const { accounts: [account] } = await f["standard:connect"].connect();
    const request = { transaction: Uint8Array.of(1, 2, 3), account, chain: "solana:mainnet" };
    const submit = f["opensquadron:proposeTransaction"].proposeTransaction;
    const result = await submit(request);
    assert.equal(result.index, "7");
    assert.equal(result.signature, undefined);
    for (const method of ["signTransaction", "signAndSendTransaction"]) {
      await assert.rejects(f["solana:" + method][method](request), /proposal #7 created.*No transaction was executed/);
    }
    assert.equal(requests.length, 4);
    assert.deepEqual(requests[1], { action: "propose", account: address, transaction: "AQID", session, chain: request.chain });
    for (const wrong of [{ account: { address: "other" } }, { chain: "solana:devnet" }, { transaction: new Uint8Array(1233) },
      { transaction: new Uint8Array() }, { transaction: "text" }]) {
      await assert.rejects(submit({ ...request, ...wrong }));
    }
    await assert.rejects(submit(request, request));
    assert.equal(requests.length, 4);
  });
  test(platform + " · concurrent, stale, cancelled and navigated requests do not reconnect", async () => {
    const { wallet, window, respond } = makeBrowser(platform);
    let release;
    respond(() => new Promise(r => { release = r; }));
    const connect = wallet.features["standard:connect"].connect;
    const ongoing = connect();
    await assert.rejects(connect(), /current request/);
    await assert.rejects(wallet.features["standard:disconnect"].disconnect(), /current request/);
    window.dispatchEvent(new Event("pagehide"));
    release(approved);
    await assert.rejects(ongoing, /no longer connected/);
    assert.equal(wallet.accounts.length, 0);
    respond(() => { throw new Error("Cancelled"); });
    await assert.rejects(connect(), /Cancelled/);
    respond(() => approved);
    await connect();
    window.dispatchEvent(new Event("opensquadron:disconnect"));
    assert.equal(wallet.accounts.length, 0);
  });
  test(platform + " · a competing disconnect cannot strand a pending vault request", async () => {
    const { wallet, requests, respond } = makeBrowser(platform);
    let release;
    const connect = wallet.features["standard:connect"].connect;
    const disconnect = wallet.features["standard:disconnect"].disconnect;
    const { accounts: [account] } = await connect();
    respond(() => new Promise(resolve => { release = resolve; }));
    const pending = wallet.features["opensquadron:proposeTransaction"].proposeTransaction({
      account, transaction: Uint8Array.of(1, 2, 3),
    });
    await assert.rejects(disconnect(), /current request/);
    assert.equal(wallet.accounts[0], account);
    assert.equal(requests.length, 2);
    release(receipt);
    assert.equal((await pending).index, receipt.index);
    respond(() => ({}));
    await disconnect();
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2], { action: "disconnect", session });
    assert.equal(wallet.accounts.length, 0);
  });
}
