# S02 Settings

Apps: web desktop, web 390, Android. Builders: WEB-03 (`apps/web/src/features/settings/`), A-07 (`feature/settings/`).

## Design intent

1. A signer checks where the app reads the chain from and sets how it behaves on this device.
2. First: the two RPC endpoints with their latency; they are the trust anchor of every signature.
3. The primary action is "Test endpoints"; each value edits in place.
4. Never accept a single endpoint, and never accept two endpoints that resolve to the same provider without saying so.
5. It should read like a cockpit settings card: grouped, labelled, each value one tap from editing.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Endpoints group | top edge, fraction of window height | ≤ 0.22 | ≤ 0.20 | ≤ 0.20 | 0.01 | |
| Settings column | width | ≤ `layout.readingMax` | full | full | 2 | |
| Setting row | height | ≥ 48 px | ≥ 48 px | ≥ 56 dp | 0 | `layout.touchTarget` |
| Group gap | between groups | `space.6` | `space.5` | `space.5` | 2 | |
| Latency value | width change while testing | 0 | 0 | 0 | 0 | tabular |
| Endpoint URL | lines | 1, ellipsize middle, full on edit | 1 | 1 | none | `type.mono` |

## Must not change

- Group order: Endpoints, Network, Device, Notifications, Address book.
- The connected-key chip of S01.

## Layout structure

Groups, each a section header with ruler and a card of rows (label left, value right, chevron when it opens an editor):

1. **Endpoints**: "Endpoint 1" and "Endpoint 2", each with host in `type.mono`, latency chip ("84 ms") and a status dot; "Test endpoints" (outline) under the card; when both answer, one line "Both endpoints answer and agree at slot 318,204,551." in pass colour; else the failing one in stop colour.
2. **Network**: "Server" (URL or "None"), "Network" ("Mainnet"), "Explorer" ("Solscan").
3. **Device**: "App lock" toggle (Android: biometric; web: hidden), "Theme" (Day, Night, System).
4. **Notifications**: one row "Notifications" opening S26 with a summary ("Telegram on").
5. **Address book** (P1; absent until built): "Export", "Import".

Editing an endpoint opens a sheet with a URL input, "Test" and "Save"; save is disabled until the test answers.

Android: same groups; the app lock row uses the system biometric prompt to turn on.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Settings" | `type.title` | 1 | | |
| Group headers | `type.placard` | 1 | | |
| Row labels | `type.body` | 1 | | |
| Row values | `type.body`, hosts `type.mono` | 1 | tabular | |
| Latency | `type.monoSmall` | 1 | tabular | |
| Result line | `type.caption` | 2 | tabular | |

## Data

- Local settings store for endpoints, server, network, explorer, theme, app lock.
- `HealthResponse` and `ProviderStatus` when a server is set.
- `VerifiedRead` result of the endpoint test (slot, match).

## States to render

Default, testing, both pass, one failing, both on the same provider (review line), endpoint edit sheet with an invalid URL, no server, font scale 1.3, 320 px.

## Motion

Shared table in README. Toggles move their thumb over `motion.fastMs`.

## On-screen words

"Settings", "Endpoints", "Endpoint 1", "Endpoint 2", "84 ms", "Test endpoints", "Testing", "Both endpoints answer and agree at slot 318,204,551.", "Endpoint 2 did not answer.", "Both endpoints are the same provider. Use two providers.", "Network", "Server", "None", "Mainnet", "Explorer", "Solscan", "Device", "App lock", "Theme", "Day", "Night", "System", "Notifications", "Telegram on", "Edit endpoint", "URL", "Test", "Save", "That is not an https URL.", "Address book", "Export", "Import".

## Test ids

`s02`, `s02-rpc-1`, `s02-rpc-2`, `s02-rpc-test`, `s02-rpc-result`, `s02-server`, `s02-network`, `s02-explorer`, `s02-app-lock`, `s02-theme`, `s02-notifications`, `s02-edit-url`, `s02-edit-save`.

## Renders

`S02-1280-day-default.png`, `S02-1280-night-default.png`, `S02-390-day-default.png`, `S02-390-night-default.png`, `S02-a360-day-default.png`, `S02-a412-night-default.png`, `S02-390-day-testing.png`, `S02-390-day-failing.png`, `S02-390-day-same-provider.png`, `S02-390-day-edit.png`, `S02-320-day-default.png`, `S02-a360-day-scale130.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
