# Member alerts on Android

Local comparisons on manual refresh and Firebase member alerts are separate opt-ins. No service, wallet or permission prompt is required for the other screens.

A Firebase build needs the release pipeline's matching app configuration, a WEB_HOST of app.opensquadron.com and a server origin of https://api.opensquadron.com. The manifest disables automatic token generation and analytics collection. The app requests a Firebase token only after consent or to refresh an existing enrollment on the same project. The push-off build compiles without Firebase and can still remove existing records with the pinned API.

S26 displays the selected events and the complete Sign In With Solana message before the hold. WalletBridge only signs that member challenge. Both mainnet RPCs verify membership before and after the wallet opens. Revocation can proceed after offboarding. A session lives in memory for at most the signed validity period and does not transfer across wallets, squadron changes or RPC settings.

The no-backup journal is scoped to a member and squadron. Before any POST it saves a SHA-256 digest of the exact token text, then records the returned ID on success. A lost response can be recovered by owner and digest. Rotation registers the new token before deleting the old one. Pausing drops incoming events locally before attempting server removal. A pending change resumes on foreground with a valid session or needs a new explicit sign-in. Reconnect the same wallet and open the same squadron to finish pending changes after switching. The SDK controls its own token storage.

The service accepts only data messages with type, multisig and optional canonical decimal index. The phone supplies generic copy. A tap queues that hint without exposing a deep link to the navigation graph. After unlock, the app verifies consent, membership, and the exact proposal account on both RPCs before opening S05 or S10. Transactions still use their own signing review.

The Android gate covers the push-off build and synthetic providers. A configured Firebase build and delivery to a phone need separate release verification.
