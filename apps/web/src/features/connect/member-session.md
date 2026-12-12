# Wallet member sessions

Mount `MemberSessionProvider` inside `SigningBoundary` and `IdentityProvider`. Call
`useMemberSession()` from a feature. Only a deliberate user action should call
`requestSignIn()`. The sheet shows the exact message, network, wallet and server.
Holding the button verifies the network with both configured providers before the wallet
opens. A signature is verified against the reviewed bytes before it leaves the tab.

- `off` means the deployment has no approved endpoint. Use `memberUnavailable(reason)`
  and leave RPC features available. A runtime-entered address cannot receive signed proofs
  unless it is the app origin or the build-time `VITE_SERVER_URL`.
- `disconnected` includes watch-only access. `unsupported` means this wallet cannot sign a message.
- `idle` is ready for a sign-in request. `review` and `signing` belong to the provider.
- `active` supplies `wallet`, `expiresAt` in Unix milliseconds and `fetcher(url, init)`.
  Pass that function to the relevant member client. Never fall back to unauthenticated
  fetch, cookies, stale results or a preview when the session ends.

The fetcher accepts absolute URLs on the pinned API within `/v1/squadrons`, `/v1/mcp`,
`/v1/devices` and `/v1/notify/telegram`. It rejects redirects, overrides ambient credentials
and expires within ten minutes. It never returns a token to application code.
Bind data, outstanding work and client objects to the active fetcher. Clear member data
on changes. A 401 ends the grant. A 403 can mean current membership is missing.

`signOut()` discards the local grant and aborts pending calls. The same happens on
page exit, wallet change, disconnect, a new connection configuration or expiration.
The server retains a token digest until expiry. Signing out is separate from revoking
an existing subscription or paired client.
