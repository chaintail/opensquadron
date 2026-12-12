# Seeker wallet setup

The Wallet page follows the [Seed Vault Wallet setup guide](https://wallet-help.solanamobile.com/en/articles/11518605-setting-up-your-seed-vault-wallet). Setup belongs in the phone’s Settings and Wallet apps. OpenSquadron does not request a seed phrase, Android wallet permissions or private key access.

The Seeker mark is a display hint. It requires the model and manufacturer together, based on [reported device information](https://github.com/datasalaryman/debug-solana-mobile/blob/main/README.md). Identifying a wallet row also requires the preinstalled package and matching application label. The [reported mobile wallet package](https://github.com/solana-mobile/mobile-wallet-adapter/issues/1484) is a candidate for the device check. These values still need confirmation on hardware. A mismatch leaves the regular Mobile Wallet Adapter picker available.

Only a connected wallet’s last answer is described in the card. Approval and execution still require a fresh wallet check. A wallet that has disappeared cannot be treated as connected evidence. See the debug checklist in `tools/gates/a1` for a separate device test.
