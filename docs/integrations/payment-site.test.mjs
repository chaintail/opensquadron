import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import { buildPaymentSite } from "./build-payment-site.mjs"
import data from "../../apps/web/src/features/import/check/site-payments-lookups.json" with { type: "json" }

test("standalone payment client bundles only a public test packet and the site adapter", async t => {
  const work = await mkdtemp(join(tmpdir(), "osq-payment-site-"))
  t.after(() => rm(work, { recursive: true, force: true }))
  const file = join(work, "payment.html")
  const hash = await buildPaymentSite(file)
  const html = await readFile(file, "utf8")
  assert.equal(hash, createHash("sha256").update(html).digest("hex"))
  assert.match(html, /default-src 'none'/)
  for (const tag of ["script", "style"]) {
    const contents = html.split("<" + tag + ">")[1].split("</" + tag + ">")[0]
    assert.ok(html.includes("sha256-" + createHash("sha256").update(contents).digest("base64")))
  }
  assert.ok(html.includes(data.sol.transaction))
  assert.ok(html.includes(data.vault))
  assert.ok(html.includes("wallet-standard:register-wallet"))
  assert.ok(html.includes("opensquadron:proposeTransaction"))
  assert.ok(!html.includes(data.mixed.transaction))
  assert.ok(!html.includes(data.createKey))
  for (const row of data.tables) assert.ok(!html.includes(row.dataB64))
  assert.doesNotMatch(html, /__opensquadronBanks|__sendWallet|<script src|solana:signTransaction|app\.opensquadron\.com/)
  await assert.rejects(buildPaymentSite(file), { code: "EEXIST" })
})

test("the sample directs uncertain results to Apps once without offering a second review", async t => {
  const work = await mkdtemp(join(tmpdir(), "osq-payment-result-"))
  t.after(() => rm(work, { recursive: true, force: true }))
  const file = join(work, "site.html")
  await buildPaymentSite(file)
  const script = (await readFile(file, "utf8")).split("<script>")[1].split("</script>")[0]
  const index = "9007199254740993"
  const check = "No receipt. Check Apps in OpenSquadron before trying again."
  for (const [reply, expected] of [
    [() => [{ status: "pending", index }], `Creation unconfirmed. Check request #${index} in OpenSquadron Apps.`],
    [() => { throw new Error("Interrupted") }, check],
    [() => null, check],
    [() => ({ status: "paid", index }), check],
  ]) {
    const window = new EventTarget()
    const element = () => ({ append() {}, addEventListener(name, handler) { this[name] = handler } })
    const nodes = Object.fromEntries(["connect", "disconnect", "review", "address", "status", "total", "payments"]
      .map(id => [id, element()]))
    const document = { getElementById: id => nodes[id], createElement: element }
    runInNewContext(script, {
      window, document, location: { origin: "https://trade.example.test" }, Event, CustomEvent, atob, Uint8Array,
    })
    let refresh, requests = 0
    const feature = "opensquadron:proposeTransaction"
    const chains = ["solana:mainnet"]
    const account = { address: data.vault, chains, features: [feature] }
    const wallet = { chains, accounts: [], features: {
      "standard:events": { on(_event, handler) { refresh = handler; return () => {} } },
      "standard:connect": { connect() {
        wallet.accounts = [account]
        refresh()
        return { accounts: wallet.accounts }
      } },
      "standard:disconnect": { disconnect() {} },
      [feature]: { proposeTransaction() { requests += 1; return reply() } },
    } }
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", {
      detail: ({ register }) => register(wallet),
    }))
    await nodes.connect.click()
    assert.equal(nodes.review.disabled, false)
    await nodes.review.click()
    assert.equal(nodes.status.textContent, expected)
    assert.equal(nodes.review.disabled, true)
    await nodes.review.click()
    assert.equal(requests, 1)
    window.dispatchEvent(new Event("pagehide"))
  }
})

test("the CLI and companion rehearsal build the same bytes from different directories", async t => {
  const work = await mkdtemp(join(tmpdir(), "osq-site-build-"))
  t.after(() => rm(work, { recursive: true, force: true }))
  const script = fileURLToPath(new URL("build-payment-site.mjs", import.meta.url))
  const file = join(work, "site.html")
  const hash = await buildPaymentSite(join(work, "reference.html"))
  const stamp = execFileSync(process.execPath, [script, file], { cwd: work, encoding: "utf8" })
  assert.equal(stamp.trim(), hash + " " + file)
  assert.equal(createHash("sha256").update(await readFile(file)).digest("hex"), hash)
})
