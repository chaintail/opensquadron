// Run from the checked-out repository root with the local Node workspace available.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const words = 'packages/decode/src/words/describe.ts'
const table = 'packages/decode/src/words/wording.json'
const workspace = resolve(process.env.OSQ_NODE_WORKSPACE || repo)
for (const file of [words, table]) {
  assert.deepEqual(readFileSync(resolve(workspace, file)), readFileSync(resolve(repo, file)))
}
const { describe } = await import(pathToFileURL(resolve(workspace, words)))
const cases = JSON.parse(readFileSync(resolve(repo, 'packages/vectors/out/decode-jupiter/ix.json'))).cases
const names = ['sol_short_open', 'sol_short_full_close', 'sol_short_partial_close', 'btc_short_open_above_2p53']
const rows = names.map(name => {
  const { expected } = cases.find(row => row.name === name)
  assert.equal(expected.side, 'short')
  assert.equal(expected.settle, 'keeper')
  return { name, ...describe(expected) }
})
const frozen = new URL('hedge.json', import.meta.url)
if (process.argv[2] === '--write') writeFileSync(frozen, JSON.stringify(rows, null, 2) + '\n', { flag: 'wx' })
assert.deepEqual(rows, JSON.parse(readFileSync(frozen)))
for (const row of rows) console.log('ok ' + row.name)
