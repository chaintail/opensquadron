import { strict as assert } from "node:assert"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import { connectVault, disconnectVault, requestProposal, watchVaults } from "./vault-app.mjs"

const mobile = {
  iPhone: "../../apps/ios/App/Features/DApps/VaultWallet.js",
  Android: "../../apps/android/app/src/main/kotlin/com/opensquadron/app/feature/dapps/assets/VaultWallet.js",
}

// These tests cover the real mobile JavaScript transports with a simulated native
// reply. The extension review tests cover the actual wire and the Wallet Standard registry.
for (const [platform, path] of Object.entries(mobile)) {
  test(platform + " waits for a user selection, normalizes a pending receipt and discards a stale account", async () => {
    const window = new EventTarget()
    window.top = window
    const calls = []
    const postMessage = async text => {
      const request = JSON.parse(text)
      calls.push(request)
      if (request.action === "connect") {
        return { address: "test-vault", publicKey: Array(32).fill(0), session: "fixture" }
      }
      return { status: "pending", index: "9007199254740993", proposal: "test-proposal" }
    }
    if (platform === "iPhone") window.webkit = { messageHandlers: { openSquadron: { postMessage } } }
    else window.openSquadronNative = {
      async postMessage(text) { this.onmessage({ data: JSON.stringify({ payload: await postMessage(text) }) }) },
    }
    let wallet
    window.addEventListener("wallet-standard:register-wallet", event => {
      event.detail({ register: value => { wallet = value } })
    })
    runInNewContext(readFileSync(new URL(path, import.meta.url), "utf8"),
      { window, location: { protocol: "https:" }, CustomEvent, Uint8Array, btoa })
    const seen = []
    const stop = watchVaults({ get: () => [wallet], on: () => () => {} }, ([choice]) => seen.push(choice.account))
    assert.deepEqual(seen, [null])
    assert.equal(calls.length, 0)
    const account = await connectVault(wallet)
    assert.equal(seen[1], account)
    const bytes = Uint8Array.of(1, 2, 3)
    await assert.rejects(requestProposal(wallet, { ...account }, bytes), /connected mainnet vault/)
    await assert.rejects(requestProposal(wallet, account, new Uint8Array(1233)), /1,232/)
    const pending = requestProposal(wallet, account, bytes)
    await assert.rejects(requestProposal(wallet, account, bytes), /Finish the current/)
    assert.deepEqual(await pending, { status: "pending", index: "9007199254740993" })
    assert.deepEqual(calls[1], {
      action: "propose", session: "fixture", chain: "solana:mainnet", account: account.address, transaction: "AQID",
    })
    await disconnectVault(wallet)
    assert.deepEqual(seen, [null, account, null])
    stop()
    await connectVault(wallet)
    assert.equal(seen.length, 3)
    await assert.rejects(requestProposal(wallet, account, bytes), /connected mainnet vault/)
    assert.deepEqual(calls.map(c => c.action), ["connect", "propose", "disconnect", "connect"])
  })
}

test("ambiguous, missing or malformed receipts never prompt a second request or a standard signature", async () => {
  const feature = "opensquadron:proposeTransaction"
  const account = { chains: ["solana:mainnet"], features: [feature] }
  const good = { status: "submitted", index: "1" }
  for (const reply of [null, [], [good, good], { ...good, status: "executed" },
    { ...good, index: 1 }, { ...good, index: "0" }, { ...good, index: "18446744073709551616" }]) {
    let calls = 0
    const wallet = { accounts: [account], features: {
      [feature]: {
        proposeTransaction() {
          calls += 1
          return reply
        },
      },
    } }
    await assert.rejects(requestProposal(wallet, account, Uint8Array.of(1)), /Unrecognized receipt\. Check Apps in OpenSquadron before trying again\./)
    assert.equal(calls, 1)
  }
})
