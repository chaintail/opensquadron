// Site-side example. Only the app's trusted review can authorize a proposal.
const feature = "opensquadron:proposeTransaction"
const chain = "solana:mainnet"

function supports(wallet) {
  return wallet?.chains?.includes(chain) &&
    typeof wallet.features?.[feature]?.proposeTransaction === "function" &&
    typeof wallet.features?.["standard:connect"]?.connect === "function" &&
    typeof wallet.features?.["standard:disconnect"]?.disconnect === "function" &&
    typeof wallet.features?.["standard:events"]?.on === "function"
}

// Supply getWallets() from @wallet-standard/app. Render choices without prompting.
// A name or icon in the page cannot establish the identity of an extension.
export function watchVaults(registry, render) {
  const changes = new Map()
  function refresh() {
    const wallets = registry.get().filter(supports)
    for (const [wallet, stop] of changes) {
      if (wallets.includes(wallet)) continue
      stop()
      changes.delete(wallet)
    }
    for (const wallet of wallets) {
      if (!changes.has(wallet)) changes.set(wallet, wallet.features["standard:events"].on("change", refresh))
    }
    render(wallets.map(wallet => ({ wallet, account: wallet.accounts[0] ?? null })))
  }
  const registered = registry.on("register", refresh)
  const removed = registry.on("unregister", refresh)
  refresh()
  return () => {
    registered()
    removed()
    for (const stop of changes.values()) stop()
    changes.clear()
  }
}

function checkAccount(wallet, account) {
  if (!account || wallet.accounts.length !== 1 || wallet.accounts[0] !== account ||
      !account.chains.includes(chain) || !account.features.includes(feature)) {
    throw new Error("Choose the connected mainnet vault again.")
  }
}

export async function connectVault(wallet) {
  if (!supports(wallet)) throw new Error("Choose a wallet that supports vault proposals.")
  const { accounts } = await wallet.features["standard:connect"].connect()
  checkAccount(wallet, accounts[0])
  return accounts[0]
}

// Call once from a separate Review action. A receipt is informational and never
// proves payment. In particular, never retry automatically on a lost response.
export async function requestProposal(wallet, account, transaction) {
  checkAccount(wallet, account)
  if (!(transaction instanceof Uint8Array) || !transaction.length || transaction.length > 1232) {
    throw new Error("Supply one serialized, unsigned transaction of up to 1,232 bytes.")
  }
  const reply = await wallet.features[feature].proposeTransaction({
    account, chain, transaction: new Uint8Array(transaction),
  })
  const result = Array.isArray(reply) ? (reply.length === 1 ? reply[0] : null) : reply
  const { status, index } = result ?? {}
  if (!["submitted", "pending"].includes(status) || typeof index !== "string" ||
      !/^[1-9]\d{0,19}$/.test(index) || BigInt(index) > 18446744073709551615n) {
    throw new Error("Unrecognized receipt. Check Apps in OpenSquadron before trying again.")
  }
  return { status, index }
}

export function disconnectVault(wallet) {
  return wallet.features["standard:disconnect"].disconnect()
}
