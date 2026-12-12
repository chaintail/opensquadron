# Seeker device checks · G-A1

Use the debug APK only on an isolated test phone with a disposable wallet and screen lock. Verify its build and SHA-256 against the CI summary first. The debug build also contains the fixture server. Keep it off production devices. Do not record a recovery phrase, PIN, unlock prompt, authorization token or FCM token.

1. In **Wallet**, check the Seeker mark, the preinstalled Seed Vault Wallet label and package, then connect the intended test account. Compare the full key. If detection differs, note the mismatch and stop. The mark is a phone and package hint, never device attestation. Follow [Solana Mobile’s setup guide](https://wallet-help.solanamobile.com/en/articles/11518605-setting-up-your-seed-vault-wallet) in Settings and Wallet if needed.
2. Open **More → Device checks**. Confirm the account. Choose **Review local sign-in**. Check the one-time message and its expiry. Tap briefly to confirm nothing opens. Hold to open the wallet, then decline. Confirm no result is kept. Repeat with a fresh message and compare it before confirming. Reject any transaction. The app verifies the detached signature locally. No server session, funds or permissions are needed.
3. Check that the wallet trip itself did not cause a second app unlock. Separately background the app for at least a minute and verify the lock and biometric return. Confirm relocking clears the result. Test an expired challenge, a changed account and a revoked grant. Each must require a new review.
4. Keep a redacted device recording for acceptance. In **Device checks**, record only observations from separately authorized tests. Public Explorer links are validated for format only. No link is fetched. Leave unsupported or unobserved items unchecked.

| Item | Evidence still needed |
|---|---|
| a | A confirmed legacy approval on the test squadron, with a public transaction link. |
| b, b2 | Separate version 0 executions without and with an address lookup table. Verify table use independently. |
| c | Two distinct signatures in a single lab association. This app always uses one transaction per session. |
| d | Historical lab evidence that a creation preserved the create key’s partial signature. This screen cannot create or fund a squadron. |
| e | A visible remote FCM test push on a provisioned build after normal opt-in. A local alert or Android permission alone cannot prove delivery. |
| f | Read the rechecked capability result after local sign-in. Record explicit support, implicit legacy support or absence. None proves transaction acceptance. |
| g | From another app, open a trusted squadron HTTPS link and confirm the exact group or proposal. [Android domain status](https://developer.android.com/training/app-links/verify-android-applinks) alone cannot prove routing. |

5. Choose **Review report**. Public links are omitted unless selected. Compare the preview before opening the share sheet. The fingerprint is SHA-256 of the base58 signature. The local message, signature, grant and address are excluded. Clear the results and disconnect afterwards. A device report does not change a production gate file or enable a signing path.
