# Private Android store review

**This checkout produces an incomplete draft.** It contains no publisher profile, signed Android release or approved device captures. The [publisher checklist](../../../../docs/dapp-store.md) covers live requirements, costs, legal material and the owner’s filing steps. Nothing here signs, requests a credential, contacts the store, uploads files or authorizes a transaction.

Use a trusted checkout and tools on Linux, with Node 24, `rsvg-convert` and Python 3 with Pillow available in isolated mode. Run from the repository root. Choose an existing private parent outside all checkouts. The commands below make a fresh directory for each run.

```sh
umask 077
KIT=apps/android/dappstore/submission
PRIVATE=$(mktemp -d)
node "$KIT/check.mjs" draft "$PRIVATE/draft"
(cd "$PRIVATE/draft" && sha256sum --check SHA256SUMS)
```

Review `listing.json`, `whats-new.txt`, `icon.png` and `banner.png`. The store’s [listing guidelines](https://docs.solanamobile.com/dapp-store/listing-page-guidelines) apply. `status.json` lists outstanding checks and the exact SHA-256 values of [the copy](../config.yaml) and rendered artwork. Compare the spelling, contrast and icon overlay at store size. If any file needs a change, update the source, regenerate the draft and repeat approval. Editing output files breaks the manifest.

## Assemble the private inputs

```sh
mkdir "$PRIVATE/input"
cp "$PRIVATE/draft/publisher.example.json" "$PRIVATE/input/publisher.json"
```

Complete the [publisher form](../assets/publisher.example.json) in that private copy only. Never include keys, wallet files, tokens, personal documents or credentials. The input directory accepts only `publisher.json`, consecutive capture files and the three Android release files. Set a confirmation to `true` only after the named check. Unknowns must stay empty and block the packet.

| Group | Values to supply |
| --- | --- |
| Publisher | Approved name, `profileType` of `individual` or `organization`, public publisher and app websites, working contact and support addresses. |
| Policies | Public HTTPS URLs for terms, privacy and the approved EULA. Terms and EULA may share a page if it contains both. Keep privacy separate. Use direct URLs without credentials, query strings, fragments or custom ports. Open the pages and compare the text and links with the installed app. |
| `portal` | Time of the live owner readout, approved identity, permission to add this listing, verified name and package availability, wallet custody and `storage` of `R2`, `ArDrive` or `S3`. Check any second-app limits. |
| `portal.fees` | Fill each category with an object mapping currency code to a nonnegative decimal **string**. Use `{"SOL":"0"}` only for a confirmed zero quoted in SOL. Include all costs once and split currencies when needed. Supply the independent quote totals in `portal.totals` in the same format. The checker adds each currency exactly with up to 18 fractional places. Recheck the current quotes at filing. |
| `release` | Use the independent freeze record. Supply the source tag, Android tag, full 40-character commit, lowercase APK SHA-256 and the actual Boolean push configuration. The two local tags must resolve to that commit. |
| `approval` | Copy the reviewed draft pins from `status.json`. Confirm listing, contacts, live links, policy review, in-app legal text and links, charges, real arm64 installation and flows. Record the device model, capture time and ordered array of lowercase screenshot SHA-256 values. |

Use UTC timestamps such as `YYYY-MM-DDTHH:mm:ssZ`. Capture time must be on or after the release build. Keep the profile readout, actual payment approvals and any later portal receipts separate from the checkout.

### Release and capture files

Use the frozen **signed** [Android release](../../release/README.md) in its original form. For an Android tag `android-X.Y.Z`, place `opensquadron-X.Y.Z.apk`, `opensquadron-X.Y.Z.apk.sha256` and `opensquadron-X.Y.Z.release.json` directly under `input`. Include the `-rcN` suffix in all three names for a release candidate. Use the tagged version and its derived code, never a default development version. A debug or unsigned build cannot stand in for a release.

Add the four to eight PNGs from the [capture plan](../assets/CAPTURES.md), starting at `01.png`. Review all pixels for private information and check the screenshots against that APK on the device. Use still, opaque RGB or RGBA PNGs with no text, EXIF or trailing data and no more than 20 million pixels. The kit accepts 9:16 or 16:9 up to 3,000,000 bytes per shot and advises when either side is under 1080 pixels. These are local inspection choices within the store’s broader format options.

## Verify and package

Use trusted local Git, Java and Android SDK Build Tools with `zipalign`, `apksigner` and `aapt2`. Point `ANDROID_BUILD_TOOLS_DIR` at the installed tools if needed. Set `FROZEN_APK_SHA256` from the independently approved freeze record. Deriving that value from the candidate defeats the comparison.

```sh
node "$KIT/check.mjs" bundle "$PRIVATE/input" "$PRIVATE/packet" "${FROZEN_APK_SHA256:?Use the approved APK digest}"
(cd "$PRIVATE/packet" && sha256sum --check SHA256SUMS)
```

The checker compares the exact source targets and digest, then uses [release verification](../../release/verify-apk.mjs) with the public certificate pin, package, version, SDK, push and debug checks. It rechecks the checksum and metadata, runs the Android release content scan and inspects the packaged ABI libraries. Each native library must have a 64-bit AArch64 counterpart. Absence of packaged native libraries is reported separately. The verifier checks local bytes and declarations only. It cannot prove store eligibility, provenance of shots, device compatibility, legal compliance, tag authenticity, live URL availability or a real fee quote.

The private packet contains listing and contact fields, release notes, images, the exact three release files, owner declarations in `status.json` and `SHA256SUMS`. Compare the manifest digest printed by the checker before relying on the list. Only use the individual approved listing materials and APK in the portal. **Never upload the directory, internal status, fee record or form.** A failed run gives no valid packet. Preserve the source files, resolve the named issue and use a fresh output path.

## Rehearse without publisher inputs

```sh
node --test --test-concurrency=1 "$KIT/review.test.mjs"
```

This suite exercises the real local checker with temporary synthetic ZIPs, small pixel patterns and simulated Git and Android tool output. It checks rejection of inconsistent declarations, fees, assets, signer information and release contents. It performs no signing or physical-device verification and provides no release artifact.
