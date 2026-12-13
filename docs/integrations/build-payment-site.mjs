/** Produce the independent Wallet Standard page as a single offline HTML file. */
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const digest = (data, format = "base64") => createHash("sha256").update(data).digest(format)

export async function buildPaymentSite(output) {
  const data = new URL("../../apps/web/src/features/import/check/site-payments-lookups.json", import.meta.url)
  const { vault, sol } = JSON.parse(await readFile(data, "utf8"))
  const bytes = Buffer.from(sol.transaction, "base64")
  if (digest(bytes, "hex") !== sol.transactionSha256 || bytes[0] !== 1 ||
      bytes.length > 1232 || bytes.subarray(1, 65).some(Boolean) || bytes[65] !== 128) {
    throw new Error("Expected the unsigned v0 payment fixture.")
  }
  // Nothing from the table accounts, test bank, member wallet or review UI is bundled.
  const packet = { transaction: sol.transaction, payments: sol.payments, totalRaw: sol.totalRaw }
  const { outputFiles } = await build({
    // Keep module labels and the CSP digest identical in the CLI and browser tests.
    absWorkingDir: fileURLToPath(new URL("../../", import.meta.url)),
    entryPoints: [fileURLToPath(new URL("payment-site.mjs", import.meta.url))],
    define: { PAYMENT_REQUEST: JSON.stringify({ vault, sol: packet }) },
    platform: "browser", target: "chrome116", format: "iife", bundle: true, write: false,
  })
  const script = outputFiles[0].text
  if (/<\/script/i.test(script)) throw new Error("Unexpected HTML in client script.")
  const template = await readFile(new URL("payment-site.html", import.meta.url), "utf8")
  const style = template.split("<style>")[1].split("</style>")[0]
  const html = template.replace("STYLE_HASH", digest(style))
    .replace("SCRIPT_HASH", digest(script)).replace("CLIENT_JS", () => script)
  await writeFile(output, html, { flag: "wx" })
  return digest(html, "hex")
}

if (import.meta.main) {
  const output = process.argv[2]
  if (!output || process.argv.length !== 3) throw new Error("Provide a new HTML output path.")
  console.log(await buildPaymentSite(output), output)
}
