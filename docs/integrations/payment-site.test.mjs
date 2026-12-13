import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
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
