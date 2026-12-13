// This example is deliberately inert outside the isolated rehearsal origin.
import { getWallets } from "@wallet-standard/app"
import { connectVault, disconnectVault, requestProposal, watchVaults } from "./vault-app.mjs"

function mount() {
  // The build includes the unsigned packet and its local labels only.
  const { vault, sol } = PAYMENT_REQUEST
  const connect = document.getElementById("connect")
  const disconnect = document.getElementById("disconnect")
  const review = document.getElementById("review")
  const status = document.getElementById("status")
  const list = document.getElementById("payments")
  const address = document.getElementById("address")
  const total = sol.payments.reduce((sum, payment) => sum + BigInt(payment.raw), 0n)
  if (total.toString() !== sol.totalRaw) throw new Error("Payment total changed.")
  document.getElementById("total").textContent = (total / 1000000000n) + "." +
    (total % 1000000000n).toString().padStart(9, "0") + " SOL"
  for (const [i, payment] of sol.payments.entries()) {
    const line = document.createElement("li")
    const label = document.createElement("span")
    const amount = document.createElement("strong")
    const key = document.createElement("code")
    const first = sol.payments.findIndex(p => p.recipient === payment.recipient)
    label.textContent = first === i ? "Payment " + (i + 1) : "Payment " + (i + 1) + " · repeats " + (first + 1)
    amount.textContent = payment.amount + " SOL"
    key.textContent = payment.recipient
    line.append(label, amount, key)
    list.append(line)
  }

  let choice
  let selected
  let busy = false
  let requested = false
  let message = ""
  function render() {
    const account = choice?.account
    const current = account && selected?.wallet === choice.wallet && selected.account === account
    address.textContent = account?.address ?? "No vault connected"
    connect.disabled = busy || requested || !choice || !!account
    disconnect.disabled = busy || !account
    review.disabled = busy || requested || !current || account.address !== vault
    status.textContent = message || (account?.address && account.address !== vault ? "This is a different vault. Disconnect to stop."
      : current ? "Check all four payments before opening review."
      : choice ? "Connect to share only the public vault address."
      : "Share the test vault from the companion toolbar.")
  }

  // Registration can arrive after this tab loads. Drop any stale account object.
  const stop = watchVaults(getWallets(), choices => {
    choice = choices.length === 1 ? choices[0] : null
    if (selected && (selected.wallet !== choice?.wallet || selected.account !== choice.account)) selected = null
    render()
  })
  window.addEventListener("pagehide", stop, { once: true })

  connect.addEventListener("click", async () => {
    if (connect.disabled) return
    busy = true
    message = ""
    render()
    try {
      const { wallet } = choice
      const account = await connectVault(wallet)
      if (choice?.wallet !== wallet || choice.account !== account) throw new Error("Account changed.")
      selected = { wallet, account }
    } catch {
      message = "Couldn’t connect the test vault. Check site access in OpenSquadron."
    } finally {
      busy = false
      render()
    }
  })
  disconnect.addEventListener("click", async () => {
    if (disconnect.disabled) return
    busy = true
    selected = null
    render()
    try { await disconnectVault(choice.wallet) }
    catch { message = "Check site access in OpenSquadron." }
    finally {
      busy = false
      render()
    }
  })
  review.addEventListener("click", async () => {
    if (review.disabled || requested) return
    requested = true
    busy = true
    message = "Review in OpenSquadron. Nothing has been paid."
    render()
    try {
      const { wallet, account } = selected
      const packet = Uint8Array.from(atob(sol.transaction), c => c.charCodeAt(0))
      const { status, index } = await requestProposal(wallet, account, packet)
      message = status === "submitted"
        ? `Proposal #${index} created. Members still need to vote and execute.`
        : `Proposal #${index} is pending. Check confirmation in OpenSquadron.`
    } catch {
      message = "No receipt. Check Proposals in OpenSquadron before trying again."
    } finally {
      busy = false
      render()
    }
  })
}

if (location.origin === "https://trade.example.test") mount()
