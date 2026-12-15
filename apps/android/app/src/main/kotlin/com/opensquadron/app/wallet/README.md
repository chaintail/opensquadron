# Wallet bridge and app lock

`com.opensquadron.app.wallet` is the only path from the app to a wallet; `com.opensquadron.app.auth` is the app lock.

## Signing rule

The phone signs only what it decoded itself and what the person was shown.

- `WalletBridge.sign(prepared, intent, route)` is the one signing entry. It takes the contract `PreparedTx` and the `SignIntent` the screen showed.
- Member sign-in is separate from transaction signing. Alert changes and agent review use distinct, single-use challenges bound to the connected account, squadron, mainnet and pinned origins. Agent review covers private reads and a separately confirmed pause. The bridge verifies the exact local statement, authorization and signature at return. Only a sealed statement created on this phone can be signed. A debug-only subtype in `tools/gates/a1` checks local wallet access and cannot pass as a member sign-in. The Connect screen also supports a local public key check before joining a treasury. It shows the exact single-use message, verifies the signature on the phone and discards it. This check cannot create a member session or grant voting rights.
- Before the wallet opens, the bridge calls its `TransactionVerifier` with the connected account. A `Refuse` ends the request with `SignOutcome.Refused`; the wallet never opens.
- On `Pass` the verifier returns the wire bytes it checked. The bridge parses them, checks the size limit and that the fee payer is the connected account, and hands exactly those bytes to the wallet.
- A wallet request needs a `Release`. `Release` is a sealed interface whose only implementation is private to `WalletBridge.kt`, so neither a transport nor any other code can ask a wallet to sign bytes the verifier did not pass.
- The verifier is fixed when the bridge is created. `WalletBridge` takes the contract `PreparedTx` and `SignIntent` from `opensquadron.chaincore.model` directly.
- `MwaWalletTransport` implements `WalletTransport` over Solana Mobile Wallet Adapter `clientlib-ktx` 2.0.8 (`authorize`, `reauthorize`, `getCapabilities`, `signAndSendTransactions`, `signTransactions`) and is the only file in the app that imports `com.solana.mobilewalletadapter.*`.

## Sessions

- Every `sign` opens its own Mobile Wallet Adapter association, reauthorizes with the kept token, checks that the wallet still grants the account the transaction was built for, reads `get_capabilities`, sends one request with one transaction and closes. Sessions never overlap (`SignOutcome.Busy`).
- `SignRoute.SignAndSend` uses `signAndSendTransactions`. The default `SignRoute.SignOnly` uses `signTransactions` and is required for approvals and execution. It requires the advertised feature or legacy protocol support. A transaction returned by `signTransactions` must carry the cleared message byte for byte, keep every signature that was already there and add ours. Anything else is `SignOutcome.Altered` and must never be submitted.
- An expired token on connect or a transaction can trigger a new authorization in the same association. A detached statement must use the reviewed grant. Reset, changed or expired grants stop the check and require a new review.
- A cancelled activity, a detached launcher or a cancelled caller cannot continue to a signing request. The shared transport rejects overlapping associations, even across different screens. A late result cannot replace a newer wallet or restore a grant removed during review.
- The session has one deadline (`WalletTimeouts`). `TimedOut(requestSent = true)` and `Unsettled` mean the wallet may have submitted: read the proposal from chain before signing again.

## Wallet picker

`WalletPicker.installed(packageManager)` lists enabled, exported handlers of `solana-wallet:/v1/associate/local`. The picker ranks the preinstalled `com.solanamobile.wallet` with the expected Seed Vault Wallet label first, then other preinstalled wallets, then the rest by name. The Seeker mark also requires a matching handset profile. These are presentation checks only. The package is pinned in every picker-initiated wallet intent, and the app still verifies the account and signed bytes on return.

## Identity

`AppIdentity.Ours`: name OpenSquadron, uri `https://<web host>` from `docs/decisions/owner.json`, icon `app-icon-512.png` relative to that uri.

## App lock

- `AppLock` starts locked, unlocks when the person confirms, and locks again after 60 s or more in the background. Trips to a wallet (`WalletTrips`, which `AppLock` implements and the bridge reports) are not background time.
- `PlatformPresence` asks for a strong biometric or the screen lock through the platform `BiometricPrompt` on Android 10 and later, and through the screen-lock confirmation before that. A phone without a screen lock opens without the lock (`LockState.NoScreenLock`).
- `AppLockGate { content }` covers the content while locked, keeps it composed, and prompts when the app comes to the front.

## What only a Seeker settles

Gate G-A1 settles these on the device: Seed Vault Wallet's label and preinstalled flag as the picker reads them; whether it reports `solana:signTransactions` (G-A1 f); v0 transactions with and without lookup tables through `signAndSendTransactions` (G-A1 b, b2); that a wallet trip does not relock the app; the biometric prompt on the Seeker's fingerprint sensor.
