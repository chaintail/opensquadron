# Android Activity export

Activity writes one row for each executed proposal in the filtered history. The phone lists newest first and the file lists oldest first. Coverage reports which indices were checked and how many were unavailable or had other statuses. The Funds and Squadron views list transactions by account instead.

The existing 35 columns keep their order. A report with a composite execution or transfers without a reliable total adds a final column named `action_details`. In JSON this is an array on each applicable row. In CSV the cell is the quoted JSON representation of that array. A row without a breakdown has a JSON null or empty CSV cell. The separate `payment_lines` field keeps the original transfer breakdown. Both fields can describe the same transfer.

## Reading terms

- `position` is a one-based decimal string in decoded action order. Repeated transfers stay separate. A setup, memo or compute budget item retains its place without the original text. Unrecognized instructions report the program address when valid. Their effects are unknown.
- A position order records its market, venue, account, side, settlement mode, price limit and any stated notional USD, base size and collateral. A linked Phoenix conversion and deposit can be one decoded funding action. The app rechecks a combined funding and order message before using a single collateral figure.
- Token quantities record the mint, decimals, display unit, exact amount and, when verified at that precision, integer `raw_amount`. All numeric terms are strings. A swap has separate input and minimum output terms. A token payment names the destination token account. The recipient’s identity cannot be inferred.
- The summary amount stays blank for mixed effects and unrelated orders. Proposal execution alone cannot establish a fill, settlement, fee, profit, loss or balance change. Missing terms stay null.
- Local labels and address-book names are excluded by default. Selecting them applies to one file and never embeds them in nested action terms. Only export to a location you trust. If saving is interrupted, discard any incomplete file.
