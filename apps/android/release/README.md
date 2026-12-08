# Android Release Pipeline

Builds, signs, verifies, and publishes signed Android APKs. The public repository has no release workflow (signing and publishing need secrets); maintainers run these scripts from a private CI.

## Tags and versioning

Tags follow `android-X.Y.Z` (stable) or `android-X.Y.Z-rcN` (release candidate, `1 <= N <= 98`).

- `versionName` strips the `android-` prefix (`android-0.1.0-rc1` -> `0.1.0-rc1`).
- `versionCode` is derived monotonically as:
  `major * 1_000_000 + minor * 10_000 + patch * 100 + (rc ?? 99)`
  so `0.1.0-rc1` (`10001`) < `0.1.0-rc2` (`10002`) < `0.1.0` (`10099`) < `0.1.1-rc1` (`10101`).
- Published tags must point to `HEAD` on `main` or a `release/*` branch.
- `workflow_dispatch` defaults to `publish: false` (build, sign, verify, and upload workflow artifacts without publishing).

## Runner

The workflow names its runner in one place (`jobs.release.runs-on`):

- Default: the self-hosted labels `[self-hosted, linux, x64, opensquadron-android]`. The repository is private and never uses GitHub-hosted runners.
- Override: set repository variable `ANDROID_RELEASE_RUNNER` to another self-hosted label or JSON label array (for example `["self-hosted","linux","x64"]`).

## Secrets and repository variables

No secret value lives in git. Configure these in GitHub repository settings before the first tag push:

| Name | Kind | Required | Purpose |
|---|---|---|---|
| `ANDROID_KEYSTORE_BASE64` | secret | yes | Base64-encoded PKCS12 or JKS release keystore |
| `ANDROID_KEYSTORE_PASSWORD` | secret | yes | Keystore store password |
| `ANDROID_KEY_ALIAS` | secret | yes | Signing key alias; must match `proof/rig-keys.json` |
| `ANDROID_KEY_PASSWORD` | secret | yes | Signing key password |
| `ANDROID_GOOGLE_SERVICES_JSON` | secret | no | Firebase `google-services.json` (raw JSON or base64). When unset, `PushService` builds disabled (`pushEnabled=false`) |
| `CLOUDFLARE_ACCOUNT_ID` | secret | publish | Cloudflare account ID owning the R2 bucket |
| `R2_ACCESS_KEY_ID` | secret | R2 mode A | R2 S3 API access key ID |
| `R2_SECRET_ACCESS_KEY` | secret | R2 mode A | R2 S3 API secret access key |
| `CLOUDFLARE_R2_API_TOKEN` | secret | R2 mode B | Cloudflare API token with R2 Edit (falls back to `CLOUDFLARE_API_TOKEN`) |
| `ANDROID_RELEASE_RUNNER` | var | no | Runner override (default the `opensquadron-android` self-hosted labels) |
| `OPENSQUADRON_SERVER_URL` | var | no | Public server origin built into `BuildConfig.SERVER_URL` |
| `ANDROID_CERT_SHA256` | var | no | Comma-separated signing cert SHA-256 fingerprints used by web `assetlinks.json`; cross-checked when set |
| `ANDROID_R2_BUCKET` | var | no | R2 bucket name (default `opensquadron-releases`) |
| `ANDROID_R2_PREFIX` | var | no | R2 key prefix (default `android`) |
| `ANDROID_R2_PUBLIC_URL` | var | no | Public base URL for R2 download links in release notes and manifests |

## Checks enforced before publishing

1. **Keystore preflight** (`prepare-keystore.mjs`): extracts the DER certificate with `keytool -exportcert` and checks its SHA-256 fingerprint against `proof/rig-keys.json` (and `ANDROID_CERT_SHA256` when set) before Gradle starts.
2. **Release build hygiene** (`apps/android/gradle/ci/check-apk.mjs --release`): rejects foreign product names and debug test assets or code.
3. **Signed APK verification** (`verify-apk.mjs`):
   - `zipalign -c -v 4` alignment check
   - `apksigner verify --verbose --print-certs` v2 signature, single signer, exact pinned certificate SHA-256
   - `aapt2 dump badging` application ID (from `docs/decisions/owner.json`), `versionName`, `versionCode`, non-debuggable
   - `aapt2 dump xmltree` non-debuggable manifest and `opensquadron.push.PushService` `android:enabled` matching Firebase presence
   - Writes and re-verifies GNU `sha256sum` file (`opensquadron-<version>.apk.sha256`) and JSON manifest (`opensquadron-<version>.release.json`)

## Published outputs

- **GitHub Releases**: attaches `opensquadron-<version>.apk`, `opensquadron-<version>.apk.sha256`, and `opensquadron-<version>.release.json` (`--prerelease` set for `-rcN` tags).
- **Cloudflare R2**:
  - `<prefix>/<tag>/opensquadron-<version>.apk` (`application/vnd.android.package-archive`, immutable cache)
  - `<prefix>/<tag>/opensquadron-<version>.apk.sha256` (`text/plain; charset=utf-8`, immutable cache)
  - `<prefix>/<tag>/opensquadron-<version>.release.json` (`application/json; charset=utf-8`, immutable cache)
  - `<prefix>/latest-rc.json` (for `-rcN`) or `<prefix>/latest.json` (for stable) with `max-age=60, must-revalidate`

## Local verification

Run the offline script and workflow test suite without Gradle or cloud credentials:

```sh
node --test apps/android/release/release.test.mjs apps/android/gradle/ci/check-apk.test.mjs
```
