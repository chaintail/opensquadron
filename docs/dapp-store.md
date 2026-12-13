# OpenSquadron on the Solana dApp Store

**Draft only · checked December 12, 2026.** The owner still needs to confirm publisher eligibility and costs. A signed release, device evidence, approved listing and legal material are outstanding. An approved submission can become public immediately, so finish the review before submitting. See [Submit a New App](https://docs.solanamobile.com/dapp-store/submit-new-app).

## Publisher and cost readout

- [ ] Record the date, individual or organization profile, approval of the corresponding KYC or KYB check, and whether **this** publisher can add `com.opensquadron.app`. The [portal guide](https://docs.solanamobile.com/dapp-store/submit-new-app) requires identity approval before adding the app. The [CLI](https://docs.solanamobile.com/dapp-store/publishing-cli) routes releases by package within an account, and [Android packaging](https://docs.solanamobile.com/dapp-store/build-and-sign-an-apk) describes multiple apps. Neither establishes an available second listing on this particular account. Confirm the slot, any limits and package availability in the portal.
- [ ] Confirm continuing access to a dedicated app publishing wallet. This wallet approves publishing transactions and will be needed for updates. Keep it separate from the Android release key and from customer wallets. Never include wallet credentials, identity documents, portal keys or signing material in the packet.
- [ ] Capture the itemized quote with time, denomination and totals in the private publisher readout. Include registration or listing charges, minting and network costs for the app and release, and storage. Record explicit zeroes only when confirmed. The [Developer Agreement sections 1.3 and 4.3](https://legal.solanamobile.com/developer-agreement) currently specifies **0% commission** and allows changes. The [FAQ](https://docs.solanamobile.com/get-started/faq) covers purchase and subscription fees. Neither establishes a zero cost to publish.
- [ ] Check the chosen storage provider. The [new app guide](https://docs.solanamobile.com/dapp-store/submit-new-app) describes Cloudflare R2 by default, ArDrive or S3 as alternatives and a SOL balance for publishing. It quotes no fixed total. **Exact charges remain unknown.** Recheck every wallet prompt against the approved amounts and stop on a mismatch. A proposed filing date in [owner decisions](decisions/owner.json) grants no spending authority.

## Listing and product review

Paths below are relative to [the store kit](../apps/android/dappstore). The checkout holds a public draft. Complete a private copy of `assets/publisher.example.json` as `publisher.json` outside the checkout. Use the [offline workflow](../apps/android/dappstore/submission/README.md) to assemble the review files.

| Check | Source or private input | Acceptance |
| --- | --- | --- |
| Package | `config.yaml`, [Gradle](../apps/android/app/build.gradle.kts), signed APK | `com.opensquadron.app` exactly. The portal identifier is case-sensitive, unique and immutable. |
| Listing | `config.yaml` → `listing.json` and `whats-new.txt` | Unique name up to 25 characters, short description up to 50, accurate long description and release notes for these exact bytes. Confirm availability in the portal. |
| Icon | `assets/icon.png` | 512 × 512 with opaque background. Compare with the [official artwork](../packages/ui-tokens/brand/app-icon-512.png). |
| Banner | `assets/banner.svg` and `assets/render.mjs` → `banner.png` | 1200 × 600. Inspect in the portal with the app icon in front. The local draft awaits visual approval. |
| Previews | `assets/CAPTURES.md` → private `01.png` through `04.png` or up to `08.png` | Approve genuine device images from the exact signed app. Verify privacy, order, orientation and consistent dimensions. |
| Publisher | `assets/publisher.example.json` → private `publisher.json` | Approved profile, website, support and contact email addresses, account and fee readout, review confirmations. |
| Legal | Private `publisher.json` plus app inspection | Public privacy policy and terms on separate HTTPS pages, approved EULA and matching in-app access. |
| Release | [Android release files](../apps/android/release/README.md) plus private freeze record | Tagged source and signed APK, checksum and release metadata. Match the approved hash and signing certificate. |

The [listing guidelines](https://docs.solanamobile.com/dapp-store/listing-page-guidelines) allow 4–8 screenshot or video previews. For images, use JPG, PNG, GIF or WebP up to 3 MB each. The first is 9:16 portrait or 16:9 landscape. Match both dimensions for the rest. At least 1080 pixels on each axis is recommended. This kit uses still PNGs for reproducible offline checks.

- [ ] Open the publisher and app websites, privacy policy and terms over public HTTPS without signing in. Check relevance, reachability and the two support channels. The [submission guide](https://docs.solanamobile.com/dapp-store/submit-new-app) flags unreachable sites and broken policy links.
- [ ] **Open product check.** The [Developer Agreement section 2.1](https://legal.solanamobile.com/developer-agreement) requires easy access inside the app to the links **and text** for the privacy policy and EULA. Verify both on the actual release. A source license alone does not cover this. Have the owner confirm whether the terms include the approved EULA.
- [ ] Review the [Publisher Policy](https://legal.solanamobile.com/publisher-policy) against actual behavior, including wallet handoffs, RPC reads, optional notifications, third-party services, data use and disclosure. Obtain appropriate review for any regulated activities and intended markets. Confirm the copy makes no unsupported availability, custody or safety claims.

## Release and filing

1. From the approved freeze, check the signed release APK against the checksum, metadata, version, package and public certificate pin. Debug, preview and unsigned artifacts are ineligible. The [store](https://docs.solanamobile.com/dapp-store/submit-new-app) requires `arm64-v8a` support and at most 2 GB. Test installation and normal flows on a compatible device. Keep this app’s signing identity for updates and use a different key for Google Play if applicable, per [Android packaging](https://docs.solanamobile.com/dapp-store/build-and-sign-an-apk).
2. The owner reviews the private packet, account, charges and timing. For a first listing, use [Add dApp](https://docs.solanamobile.com/dapp-store/submit-new-app). Saving with wallet approval mints the App NFT. Use the portal’s option to finish later to defer minting.
3. When authorized, the publisher adds a version under Releases, provides the signed APK or its verified URL and What’s New, and reviews each requested transaction. Verify **In Review** separately from **Live**. Retain the submission identifier, final costs and store decision privately. Use [store support](https://docs.solanamobile.com/dapp-store/support) for unresolved issues.
4. For [updates](https://docs.solanamobile.com/dapp-store/submit-an-update), retain package and signing key, increase version code and version name, and repeat the release review.

`config.yaml` is a local review manifest written as JSON-compatible YAML. The [current publishing CLI](https://docs.solanamobile.com/dapp-store/publishing-cli) publishes versions of an already minted app using a signed APK, portal API key and publisher signer. It documents no standalone validation command for a legacy listing YAML. The offline checks here cannot create an app, prove portal acceptance or grant permission to publish.
