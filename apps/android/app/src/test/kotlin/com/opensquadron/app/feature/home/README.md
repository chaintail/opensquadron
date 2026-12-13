# Android treasury checks

Run the Android gate with a new run name from the repository root. Use the team job wrapper on a shared box. Capture paths are private to that run.

```sh
name="treasury-$(git rev-parse --short HEAD)-$(date +%s)"
ops/run-box/android-gate.sh "$PWD" "$name"
mkdir -p "$review"
rsync -a "run-box:opensquadron-ci/$name/src/apps/android/app/build/roborazzi/treasury/home-phone.png" "$review/"
```

The same folder contains `assets-night.png` for targeted night-mode review. Inspect the phone’s value, selected vault, first proposal and visible approval count. Inspect the night assets view for the receive action, exact quantities, price age and source.

| Test | Coverage |
| --- | --- |
| `VaultReaderTest` | RPC envelopes, owner and program checks, Token-2022, amounts above 2⁵³, unsigned 64-bit maximum, incomplete discovery, independent provider disagreement, cancellation, raw address QR round trip |
| `TreasuryTest` | Current multisig and vault addresses, quote expiry, exact allocation excluding venue collateral, vote and executor roles, time locks, receipt scope and selected vault |
| `TreasuryScreensTest` | Fixture-driven phone, night, narrow 130% font scale and tablet views, registered squadron link, keyboard vault selection, clipboard target and partial balance state |

The tests use committed Android and contract fixtures and an injected RPC transport. A production receive address is always derived locally for the selected vault. The token index can omit accounts. Verified holdings and optional portfolio estimates are distinct. A missing, stale or conflicting quote suppresses the valuation. No test discovers a real wallet, starts an external share, requests permissions, signs or broadcasts.
