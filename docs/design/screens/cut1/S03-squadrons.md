# S03 Squadrons

Apps: web desktop, web 390, Android. Builders: WEB-03 (`apps/web/src/features/squadrons/`), A-07 (`feature/squadrons/`).

## Design intent

1. A signer picks which squadron to work on, or adds one by address, QR code, link or discovery from the connected key.
2. First: the list of squadrons with threshold, NAV, pending count and health dot.
3. The primary action is opening a row; "Add squadron" is the one filled button.
4. Never add a squadron that was not read from both endpoints, and never hide that a squadron has pending proposals.
5. It should read like a roster: one row per squadron, initials tile, the facts that tell you where to go.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| First row | top edge, fraction of window height | ≤ 0.24 | ≤ 0.22 | ≤ 0.22 | 0.01 | |
| Row | height | ≥ 64 px | ≥ 64 px | ≥ 64 dp | 0 | |
| Initials tile | size | 34 px | 34 px | 36 dp | 0 | `radius.md` |
| List column | width | ≤ `layout.readingMax` | full | full | 2 | |
| Row facts | lines | 2 (name; threshold, NAV, pending) | 2 | 2 | none | |
| Pending badge | min width | 18 px | 18 px | 18 dp | 0 | `color.you.base`, `radius.pill` |
| Health dot | size and shape | 8 px circle (ok), square (warn), diamond (danger) | same | same | 0 | verdict roles |

## Must not change

- The squadron switcher in the rail and the app bar opens this screen.
- Health shapes match S13 severities.

## Layout structure

- Head: title "Squadrons"; "Add squadron" (filled) on the trailing edge (desktop) or in the head row (phones).
- List card: one row per squadron: initials tile, name (or short multisig key when unnamed), second row "2 of 2", NAV, pending count ("1 pending"), health dot; trailing chevron. The current squadron has a "Current" tag.
- Row overflow menu: "Rename", "Archive", "Copy address", "Show QR".
- "Archived" group collapsed at the end.
- **Add squadron** sheet: four options as rows: "Paste address", "Scan QR" (phones and webcams), "Paste link", "Find with my key" (needs a connected wallet). Each opens an input or the scan view; the result is a preview card (name, threshold, members count, vaults count, read from both endpoints) with "Add" (filled).
- **Create** (web only): a text button "Create a new squadron" under the add options opens S04.
- **QR hand-off** (desktop): "Show QR" on a row opens a dialog with the QR of the squadron link for the phone.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Squadrons" | `type.title` | 1 | | |
| Name | `type.label` | 1 | | ellipsize |
| Facts row | `type.caption` | 1 | tabular | items spaced, no dots |
| Initials | `type.monoSmall` | 1 | | |
| Short key | `type.mono` | 1 | | |

## Data

- `SquadronListItem[]` (`multisig`, `name`, `threshold`, `memberCount`, `navUsd`, `pendingCount`, `health`).
- `SquadronSnapshot` for the add preview, from a `VerifiedRead`.

## States to render

Default with 2 squadrons, one with pending and a warn health, empty (first use), add sheet, paste address preview, discovery results (2 found, 1 already added), scanning, invalid input, archived group open, QR dialog, font scale 1.3, 320 px.

## Motion

Shared table in README. The scan view opens as a full-screen pushed view on phones.

## On-screen words

"Squadrons", "Add squadron", "Current", "2 of 2", "1 pending", "Rename", "Archive", "Copy address", "Show QR", "Archived", "Paste address", "Scan QR", "Paste link", "Find with my key", "Connect a wallet first", "Create a new squadron", "Address", "Add", "Already added", "2 members", "1 vault", "Read from 2 endpoints", "That is not a Squads multisig.", "No squadrons for this key.", "Scan this with your phone to open the squadron there.", "No squadrons yet", "Add one by address, QR code or link.", "Unnamed".

## Test ids

`s03`, `s03-row-<multisig>`, `s03-row-<multisig>-pending`, `s03-row-<multisig>-health`, `s03-add`, `s03-add-paste`, `s03-add-scan`, `s03-add-link`, `s03-add-discover`, `s03-preview`, `s03-preview-add`, `s03-create`, `s03-qr`, `s03-empty`.

## Renders

`S03-1280-day-default.png`, `S03-1280-night-default.png`, `S03-390-day-default.png`, `S03-390-night-default.png`, `S03-a360-day-default.png`, `S03-a412-night-default.png`, `S03-390-day-empty.png`, `S03-390-day-add.png`, `S03-390-day-preview.png`, `S03-390-day-discover.png`, `S03-1280-day-qr.png`, `S03-390-day-invalid.png`, `S03-320-day-default.png`, `S03-a360-day-scale130.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
