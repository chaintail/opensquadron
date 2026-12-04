# S07 Send

Apps: web desktop and web 390 (P0). Android is P1: the adaptation is listed at the end so A-tasks can build it later from this file. Builder: WEB-08 (`apps/web/src/features/send/`).

## Design intent

1. A signer proposes a transfer of SOL or an SPL token from a vault, and sees exactly what the proposal will do before creating it.
2. First: asset and amount; then recipient; the preview (fee, rent, balance after, simulation tag) sits beside or under the form.
3. The primary action is "Create proposal"; "Create and approve" is the same button's second option.
4. Never create a proposal whose preview did not simulate, and never let an address book label hide the address.
5. It should feel like writing a cheque on squared paper: the amount large, the payee plain, the stub filled in.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Tolerance | Token role |
|---|---|---|---|---|---|
| Columns | split | 58% form and 42% preview (sticky) | 1 column | 2% | gap `space.6` |
| Amount input | text size | `type.display` smaller step | `type.display` smaller step | none | tabular |
| Amount input | top edge, fraction of window height | ≤ 0.30 | ≤ 0.30 | 0.01 | |
| Quick amounts | buttons | 25%, 50%, Max, each ≥ 44 px | same | 0 | `layout.controlHeightSmall` |
| Recipient field | lines | 1 address, label under it | 2 | none | `type.mono` |
| Preview rows | count | 5 | 5 | none | |
| Create button | anchor | bottom of the preview card | dock above the bottom inset | 0 | `layout.controlHeight` |
| Validation message | distance from its field | `space.1` | `space.1` | 0 | |

## Must not change

- The decoded title of the created proposal reads through the wording table: "Send 25.00 USDC to 7xKp…3Rm2".
- Simulation tags of README.

## Layout structure

- Back bar on phones ("Send"); title "Send" on desktop.
- **From**: vault selector "Vault 0" with its balance of the chosen asset.
- **Asset**: dropdown with logo, symbol and balance ("SOL 1.9976").
- **Amount**: large input with the unit after it; under it the USD value; quick buttons "25%", "50%", "Max" (Max leaves the rent-exempt minimum for SOL and says so in the preview).
- **Recipient**: address input with paste and scan icons; address book suggestions as rows (label and short key); a resolved label shows under the full address, never instead of it. New recipient shows a review tag "New recipient".
- **Memo**: optional, 1 line.
- **Preview** card: "Network fee", "Proposal rent" (returned when the proposal closes), "Vault 0 after", "Recipient gets", the simulation tag; then "Create proposal" (filled) with a chevron menu: "Create and approve". Key line under it.
- After creation: toast "Proposal #4 created" and S10 of the proposal opens.

### Android (P1)

Same order in one column; the asset picker is a bottom sheet; the scan icon opens the camera; the create button sits in the bottom dock; signing goes through S11 with the create purpose.

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Send" | `type.title` | 1 | | |
| Field labels | `type.placard` | 1 | | |
| Amount | `type.display` smaller step | 1 | tabular | unit in `type.label` |
| USD under amount | `type.caption` | 1 | tabular | |
| Recipient | `type.mono` | 2 at 320 px | | label in `type.caption` |
| Preview labels and values | `type.body` | 1 | tabular | |

## Data

- `ValuedBalance` for balances; `AssetRef` for decimals.
- `CreateProposalArgs`; `SimulationCheck` of the inner transfer as the vault (preview tag and balance after).
- Address book (local) for labels.

## States to render

Empty form, filled SOL, filled USDC, Max with rent kept, amount above balance (error), invalid address, new recipient (review tag), not simulated (button disabled, "Simulate again"), creating, created, 320 px, font scale 1.3.

## Motion

Shared table in README. The preview values update in place as the amount changes, no tint while typing.

## On-screen words

"Send", "From", "Vault 0", "Asset", "Amount", "25%", "50%", "Max", "Recipient", "Paste", "Scan QR", "Address book", "New recipient", "Memo", "Optional", "Preview", "Network fee", "Proposal rent", "returned when the proposal closes", "Vault 0 after", "Recipient gets", "Keeps 0.0021 SOL for rent", "Simulated as vault", "Not simulated", "Simulate again", "Create proposal", "Create and approve", "Signs with Solflare, key 5Fq2…Wd8K", "Proposal #4 created", "More than Vault 0 holds.", "That is not a Solana address.", "Enter an amount above 0.".

## Test ids

`s07`, `s07-vault`, `s07-asset`, `s07-amount`, `s07-quick-25`, `s07-quick-50`, `s07-quick-max`, `s07-recipient`, `s07-memo`, `s07-preview-fee`, `s07-preview-rent`, `s07-preview-after`, `s07-sim-tag`, `s07-create`, `s07-create-approve`.

## Renders

`S07-1280-day-default.png`, `S07-1280-night-default.png`, `S07-390-day-default.png`, `S07-390-night-default.png`, `S07-390-day-filled.png`, `S07-390-day-max.png`, `S07-390-day-over.png`, `S07-390-day-new-recipient.png`, `S07-390-day-not-simulated.png`, `S07-320-day-filled.png`, `S07-390-day-scale130.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
