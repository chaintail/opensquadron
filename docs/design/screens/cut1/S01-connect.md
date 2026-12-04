# S01 Connect

Apps: web desktop, web 390, Android. Builders: WEB-03 (`apps/web/src/features/connect/`), A-07 (`feature/connect/`).

## Design intent

1. A person connects the key they sign with, or opens a squadron to watch without any key.
2. First: the wallet list, with Seed Vault Wallet at the top on a Seeker; then "Watch an address".
3. The primary action is the top wallet row; watch-only is a secondary path of equal reach.
4. Never ask for a seed phrase or a private key, and never make the wallet list look like an advert.
5. It should feel like a sign-in sheet at a front desk: one list, plain names, the mark above it.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Mark and word mark | centre, fraction of window height | 0.24 | 0.18 | 0.18 | 0.01 | |
| Wallet list | top edge, fraction of window height | ≤ 0.36 | ≤ 0.32 | ≤ 0.32 | 0.01 | |
| Panel | width | 440 px column centred | full width less `layout.gutter` × 2 | same | 2 | `color.surface.raised`, `radius.md` |
| Wallet row | height | ≥ 56 px | ≥ 56 px | ≥ 56 dp | 0 | `layout.touchTarget` minimum |
| Wallet icon | size | 32 px | 32 px | 32 dp | 0 | outline inside the edge |
| "Watch an address" | anchor | under the list, `space.5` gap | same | same | 2 | |
| Footer line | anchor | bottom, `space.5` above the window edge | bottom inset plus `space.4` | same | 2 | |
| Footer line | lines | 1 | 1 | 1 | none | |

## Must not change

- The mark from D-01's brand files, never redrawn.
- The connected-key chip (label and short key) used in the rail footer and in S02.

## Layout structure

- **All frames**: mark and "OpenSquadron" word mark; heading "Connect a wallet"; one line "Sign with your own key. OpenSquadron never holds it."; the wallet list card; "Watch an address" row (eye icon, chevron); footer "Open source. Apache 2.0." with a link "Source".
- **Web**: wallet-standard wallets found in the browser; on Android browsers the Mobile Wallet Adapter wallets too. Installed wallets first, then "More wallets" (expands). A row shows icon, name, and "Installed" in `type.caption`.
- **Android**: installed MWA wallets; Seed Vault Wallet first with a Seeker mark chip "Seeker"; others below.
- **Watch an address**: a sheet with one input (paste or scan QR), "Open" button; invalid input shows an inline error.
- **Connected state** (after connect, the screen is the connected panel): key chip (label "Your key", short key, copy), "Switch wallet", "Disconnect" (stop outline), then the squadron discovery result list from S03 ("Squadrons for this key").

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Connect a wallet" | `type.title` | 1 | | |
| Line under it | `type.body` | 2 | | |
| Wallet name | `type.label` | 1 | | |
| "Installed", "Seeker" | `type.caption`, chip `type.monoSmall` | 1 | | |
| Key | `type.mono` | 1 | | |
| Footer | `type.caption` | 1 | | |

## Data

- Wallet-standard wallet list (web); MWA wallet list (Android).
- `SessionRequest` and `SessionResponse` when the app needs a server session (Sign In With Solana message shown in the wallet).
- `SquadronListItem[]` for discovery after connect.

## States to render

No wallet found (web: "No wallet found in this browser" with links to wallet sites), wallet list, connecting ("Approve in Phantom"), connected, wallet refused ("Phantom did not connect. Try again."), watch sheet empty, watch sheet with an invalid address, Seeker with Seed Vault Wallet first, font scale 1.3, 320 px.

## Motion

Shared table in README. Connecting shows the phase-locked dots in the row that was tapped; the other rows dim to 40% at once.

## On-screen words

"OpenSquadron", "Connect a wallet", "Sign with your own key. OpenSquadron never holds it.", "Installed", "More wallets", "Seed Vault Wallet", "Seeker", "Watch an address", "Paste an address or scan a QR code", "Scan QR", "Open", "That is not a Solana address.", "Approve in Phantom", "Phantom did not connect.", "Try again", "No wallet found in this browser", "Your key", "Copy", "Switch wallet", "Disconnect", "Squadrons for this key", "Open source. Apache 2.0.", "Source".

## Test ids

`s01`, `s01-wallet-<name>`, `s01-more`, `s01-watch`, `s01-watch-input`, `s01-watch-open`, `s01-key`, `s01-switch`, `s01-disconnect`, `s01-discovered`.

## Renders

`S01-1280-day-default.png`, `S01-1280-night-default.png`, `S01-390-day-default.png`, `S01-390-night-default.png`, `S01-a360-day-seeker.png`, `S01-a412-night-seeker.png`, `S01-390-day-none.png`, `S01-390-day-connecting.png`, `S01-390-day-connected.png`, `S01-390-day-refused.png`, `S01-390-day-watch-invalid.png`, `S01-320-day-default.png`, `S01-a360-day-scale130.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
