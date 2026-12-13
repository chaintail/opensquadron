# Internal iPhone distribution

This is a manual, one-stage-at-a-time workflow for the authorized macOS build VM. **Only `dry-run` and the synthetic tests belong on an offline development host.** No stage publishes an App Store release or invites a tester. Apple validation and upload both transmit the binary, so each needs separate authorization.

## Before the first archive

- Have the owner confirm the Apple team ID, explicit App ID `com.opensquadron.app`, App Store Connect record, internal group and two intended testers (O-14). Check automatic distribution settings before upload. Apple describes [internal groups and invitations](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/).
- Use an approved clean checkout and an unused positive build number for its marketing version. Review the current encryption declaration and app privacy information with the owner before distribution. The script preserves the checked-in declaration without determining eligibility.
- Arrange the existing signing identities and appropriate local development and App Store profiles for that team. Separately authorize the App Store Connect team key on the VM for validation and upload (O-14b). Never place private keys, profiles, passphrases or tool output in the checkout, shell arguments or receipts. Only public key and issuer identifiers belong in the commands. An APNs server key stays with the notification service.
- Choose `absent` for **no push support**. This requires both the signed app and the selected profile to omit APNs. For `production` first enable push for this App ID and arrange matching profiles. Only the generated app's Release settings receive `APNs.entitlements`. Its development value is for automatic development signing. The export must show `production` on the signed app and the distribution profile. [Apple explains the APNs environment for TestFlight](https://developer.apple.com/documentation/bundleresources/entitlements/aps-environment). A valid entitlement alone cannot prove delivery.
- Use Python 3.12+ with PyYAML 6, Node 24 and Git. The VM also needs XcodeGen, Xcode 26+ and the iOS 26+ SDK. Check [Apple's upload requirements](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds) again before distribution.

## One step per invocation

Run from the repository root in Bash with a private job wrapper. Use the full approved commit and public team ID. Supply an unused output path outside the checkout with a private parent. Keep each receipt and its digest. Never point this workflow at an unrelated project.

```bash
release=apps/ios/ci/release/release.py
args=(--source "$SOURCE" --team "$TEAM" --build "$BUILD" --notifications "$NOTIFICATIONS")
"$release" dry-run "${args[@]}"
```

The dry run stages only tracked inputs, checks the owner decision and project, and runs the local registry and asset checks. It prints the intended settings. For an offline exercise use an invented team such as `AAAAA12345`. To test error handling run `python3 -B apps/ios/ci/release/test_release.py`. The test runner substitutes synthetic profiles, exports and Apple command results. No signing identity or network is used.

On the authorized VM, `preflight` also checks the tool versions and supported options, generates the scratch project and seeds a package lock. It does not verify credential availability. Archive resolution checks the exact upstream [Swift Sodium 0.9.1 revision](https://github.com/jedisct1/swift-sodium/commit/4f9164a0a2c9a6a7ff53a2833d54a5c79c957342). The archive command uses a clean Release build for the generic iOS device destination and may need access to the package source. The workflow never requests provisioning updates.

```bash
"$release" preflight "${args[@]}"
```

With the signing operation separately approved, run one command at a time. Review the archive digest before exporting and independently compare the IPA digest before authorizing any network stage.

```bash
"$release" archive "${args[@]}" --out "$OUT"
"$release" export "${args[@]}" --out "$OUT"
"$release" verify "${args[@]}" --out "$OUT"
shasum -a 256 "$OUT/export/OpenSquadron.ipa"
```

The local checks cover artifact identity, version, SDK, signing team, Apple certificate requirement, profile expiry and signer membership, entitlements, unexpected targets and the repository's release text gate. See Apple's [profile anatomy](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles) and [certificate inspection](https://developer.apple.com/documentation/technotes/tn3161-inside-code-signing-certificates). Xcode must confirm its [internal-only export settings](https://developer.apple.com/documentation/xcode/distributing-your-app-for-beta-testing-and-releases) and preserved build number. The receipts are local consistency checks within a trusted private build directory. Protect the full directory including build products, profiles, logs and symbols. Never attach it to a public report.

## Apple services

Only an authorized release operator should perform these steps. Apple's [upload guide](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds) describes validation, transport and processing. Recheck the public account identifiers and use the exact verified SHA-256. Validation requires the signed exported package. Validation alone does not distribute it.

```bash
account=(--key-id "$ASC_KEY_ID" --issuer "$ASC_ISSUER_ID")
"$release" validate "${args[@]}" --out "$OUT" "${account[@]}" --confirm-validate "$IPA_SHA256"
```

After a successful validation and separate upload approval, use the same account and binary.

```bash
"$release" upload "${args[@]}" --out "$OUT" "${account[@]}" --confirm-upload "$IPA_SHA256"
```

If a command fails, diagnose the stated stage privately. Never bypass a failing profile, capability or distribution check. Upload writes an attempt marker before contacting Apple. On timeout, warning or unexpected response, reconcile that exact version and build number with Apple before another delivery. Do not remove the marker or retry blindly.

Confirm processing, the **Internal Only** designation, outstanding compliance questions and actual access for the two intended testers in App Store Connect. Only then record TestFlight availability. Keep the physical [iPhone rehearsal](../../integration/DEVICE.md) separate from build delivery.
