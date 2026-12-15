# OpenSquadron for Android

Kotlin and Compose approver app, Seeker first. Gradle builds run in CI and in the run-box gate, never on do-box.

- `app/`: the Compose app (shell, `ui/kit`, `wallet`, `auth`, `data`, `feature/<screen>`, `panel/<panel>`, `push`).
- `chaincore/`: plain Kotlin JVM build (rpc, accounts, tx, decode, model), included by the app as a composite build when its folder exists. Its vector tests run without the Android toolchain.

## Try the Seeker app

Open **Open a link or address** and paste this public mainnet Squads multisig.

```text
87FSQbixxUHcahHJpS6sumK1g7FTbzsNKtQRQtmPFyqt
```

Tap **Check details** and compare the address, threshold and timelock. Choose **Add and open** to watch without a wallet. On Home, choose a 10%, 20% or 30% decline under **What if SOL falls?** Compare the native SOL value before and after the drop. If the token read is incomplete, refresh Home to retry. Open **Proposals → History** to inspect earlier decisions. You can complete this walkthrough without signing a message or sending a transaction.

### Verify your key with Mobile Wallet Adapter

Before asking the team to add you as a voter, check that the wallet can sign with the exact public key you plan to share. From Home, choose **Connect wallet**, pick a wallet and check the app identity. For emulator testing use Solana Mobile’s Fake Wallet with test accounts only. Never approve an unverified app with a real wallet.

1. Compare **Your key** with the intended public key and tap **Verify my key**.
2. Read the one-time statement and choose **Sign message** within 90 seconds.
3. Compare the text in the wallet and sign. The app verifies the exact signed bytes against the connected public key on the phone, then discards the signature. Cancelling or using another account does not pass the check.

This December feature requires no SOL, server session or treasury membership. It verifies control of the key. Only the treasury can grant voting rights.

### How CoinGecko API is used

The December update adds a scenario for the native SOL in the selected vaults. The app requests the SOL price through the server’s `/v1/market/prices?mints=SOL` endpoint. It multiplies the verified SOL quantity by the [CoinGecko](https://www.coingecko.com/en/api/) price and the percentage decline using decimal arithmetic. The figure excludes wrapped SOL, other tokens and hedges. The total portfolio estimate may use other providers.

The scenario requires a complete vault read and a positive CoinGecko quote no more than five minutes old. Refresh Home if the quote expires. To enable market data in a local build, set `OPENSQUADRON_SERVER_URL=https://app.opensquadron.com` in the Gradle environment. Keep the provider key on the server.

### How Solana Mobile is used

The native Kotlin app checks Squads accounts through two independent Solana RPC providers. The December update keeps the public PublicNode endpoint within its ten-account request limit while retaining both checks. Voting members can connect through Mobile Wallet Adapter. The wallet handles signing. Watching a public address grants no voting rights.

<img src="docs/multisig.png" alt="Checking the public multisig and voting threshold" width="260"> <img src="docs/sol-impact.png" alt="Estimated change in native SOL value for a 20 percent decline" width="260"> <img src="docs/approvals.png" alt="Decoded Jupiter position and two recorded votes" width="260"> <img src="docs/verified-key.png" alt="Verified test wallet signature on Android" width="260">

## Build

CI runs these from the repository root (`.github/workflows/android-debug.yml`):

```
gradle -p apps/android -Pandroid.useAndroidX=true :app:assembleDebug :app:assembleRelease :app:testDebugUnitTest
node apps/android/gradle/ci/check-apk.mjs --debug   apps/android/app/build/outputs/apk/debug/app-debug.apk $FORBID
node apps/android/gradle/ci/check-apk.mjs --release apps/android/app/build/outputs/apk/release/app-release-unsigned.apk $FORBID
```

`$FORBID` is the list of names no APK may carry; the workflow sets it. The Gradle version is the one in `gradle/wrapper/gradle-wrapper.properties`. Library versions live in `gradle/libs.versions.toml`.

### Gate on run-box

Gradle never runs on do-box. From do-box, `ops/run-box/android-gate.sh` builds any worktree on run-box without GitHub:

```
ops/run-box/android-gate.sh <worktree> <name>
# ANDROID-GATE PASS chaincore=507/507 app=OK apptests=50/50 duration=52 log=~/claudes-world/tmp/opensquadron-ci/android-gate-<name>-<ts>.log
```

It copies `apps/android` and what the build reads (table below, plus `packages/vectors/out` and `packages/decode/src/words`) to `run-box:~/opensquadron-ci/<name>/src`, then under the box-wide gate lock runs, from that copy:

```
gradle --no-daemon --console=plain --max-workers=2 -Dorg.gradle.jvmargs=-Xmx3g \
  -Pkotlin.compiler.execution.strategy=in-process -Pandroid.useAndroidX=true \
  -p apps/android/chaincore check
gradle <same flags> -p apps/android :app:assembleDebug
gradle <same flags> -p apps/android :app:testDebugUnitTest
```

`chaincore=<passed>/<total>` counts the JUnit results of the first step; `app=OK` means `app-debug.apk` was written; `apptests=<passed>/<total>` counts the JUnit results of `:app:testDebugUnitTest`. The full log is copied back next to a `.result` file holding the same line; on a failure `<log>.first-error` holds the lines around the first error. A cold run (empty Gradle cache) took about four minutes, a warm one under one minute. See `ops/run-box/README.md` for where the toolchain comes from.

Versions that built on 2026-12-04:

| Tool | Version |
|---|---|
| JDK | Temurin 21.0.12.1+1 (chaincore and app bytecode target 17, as in CI) |
| Gradle | 8.14.5 (distribution and sha256 from `gradle/wrapper/gradle-wrapper.properties`), for both builds |
| Android Gradle plugin | 8.13.2 |
| Kotlin | 2.1.21 |
| compile and target SDK | 35 (`platforms;android-35` revision 2), build-tools 35.0.0, min SDK 26 |

## What the build reads from the rest of the repository

| Input | Used for |
|---|---|
| `docs/decisions/owner.json` | application id (`appId`) and the https link host (`domain`); an answered decision replaces its default |
| `packages/ui-tokens/brand/android/` | launcher icon, as a resource folder (the app otherwise draws in stock Material 3: `shell/theme/OsTheme.kt`) |
| `packages/contracts/schema/core/DetailPanelId.json` | the panel ids and their order on S10 |
| `packages/contracts/fixtures/` | debug build only: assets served by the fixture server |
| `tools/gates/a1/debug/` | debug only, including the entry in the debug navigation registry |
| `packages/vectors/out/`, `tools/proof/diff/` | chaincore tests: the decode vectors, and the QA-02 differential suite with its 500-message corpus |
| `app/google-services.json` (gitignored; the release pipeline copies it in) | when present: the google-services plug-in, `firebase-messaging`, `BuildConfig.PUSH_ENABLED` true, the push service enabled and `PushService` built on `FirebaseMessagingService` (`app/src/push-firebase`); when absent, `app/src/push-off` |

## Screens and panels register by folder

- The application id and app module namespace are `com.opensquadron.app` (from `docs/decisions/owner.json`); app Kotlin packages live under `com.opensquadron.app.*`, while `chaincore` stays `opensquadron.chaincore.*` and generated tokens stay `opensquadron.ui.tokens`.
- A screen is a folder `app/src/main/kotlin/com/opensquadron/app/feature/<name>/` with a `Feature.kt` in package `com.opensquadron.app.feature.<name>` that declares one top-level `object` implementing `com.opensquadron.app.shell.Feature`.
- A detail panel is a folder `app/src/main/kotlin/com/opensquadron/app/panel/<id>/` with a `Panel.kt` in package `com.opensquadron.app.panel.<id>` that declares one top-level `object` implementing `com.opensquadron.app.shell.DetailPanel`. `<id>` is a `DetailPanelId`.
- The task `generate<Variant>ShellRegistry` writes `com.opensquadron.app.shell.generated.ShellRegistry` from those folders before every compile. Adding a folder adds the screen to navigation; nothing in `shell/` changes. A folder that breaks the rule stops the build with the folder named.
- `Feature.placement` puts a screen in the tab bar (`Tab`), in the app bar menu (`Menu`) or nowhere (`Pushed`, opened by another screen or a link). `Feature.links` lists link paths such as `/s/{multisig}/p/{index}`; each opens as `opensquadron://s/...` and `https://<host>/s/...`.

## Debug build

- `com.opensquadron.app.fixture.FixtureServer` starts with the debug app and answers on `http://127.0.0.1:8790` from the contract fixtures: `/v1/health`, `/v1/squadrons/<multisig>/positions`, `/v1/squadrons/<multisig>/health`, and the raw files under `/fixtures/`. Every other path answers 404 with an `ApiError` body.
- `com.opensquadron.app.data.fixture.FixtureRepositories` and its supplementary JSON files under `app/src/debug/assets/fixtures/android/` live in the `debug` source set only, with tests in `app/src/testDebug/kotlin/com/opensquadron/app/data/fixture/`.
- The release build carries no fixture code, no fixture assets and no fixture address. `gradle/ci/check-apk.mjs --release` checks that on every CI run.
- **More → Device checks** is only in the debug source set. See the [G-A1 checklist](../../tools/gates/a1/CHECKLIST.md) bundled alongside the debug APK with both SHA-256 hashes. The CI check requires the developer screen and local wallet message in debug and rejects them in release. A debug APK cannot establish that a physical wallet accepted a transaction.

## Shell design intent

What a person sees: the squadron on top, four tabs at the bottom, the screen between. Tabs switch with no motion. A pushed screen gets a back bar and no tab bar. Day palette only, because `tokens.json` has one palette.

| Element | Property | Target | Tolerance | Token |
|---|---|---|---|---|
| App bar | height below the status bar | 56 dp | 0 | `OsLayout.appBar` |
| App bar | leading padding | 16 dp | 0 | `OsLayout.gutterPhone` |
| App bar | trailing padding (glyph edge at 16 dp) | 4 dp | 0 | `OsSpace.step1` |
| Mark | size | 24 dp | 0 | `OsLayout.icon` |
| Mark to title | gap | 12 dp | 0 | `OsSpace.step3` |
| Menu and back buttons | hit area | 48 × 48 dp | 0 | `OsLayout.touchTarget` |
| Menu and back glyphs | size, stroke | 24 dp, 1.6 dp | 0 | `OsLayout.icon`, `OsStroke.icon` |
| Tab bar | height above the gesture inset | 64 dp | 0 | `OsLayout.tabBar` |
| Tab | width | window width ÷ tab count | 1 dp | |
| Tab glyph | size | 24 dp | 0 | `OsLayout.icon` |
| Glyph to label | gap | 4 dp | 0 | `OsSpace.step1` |
| Current tab mark | size, position | 24 × 3 dp, top edge, centred | 0 | `OsLayout.icon`, `OsStroke.indicator` |
| Badge | height | type line height, 18 dp | 1 dp | `OsType.badge` |
| Badge | centre offset from glyph centre | +12 dp across, −12 dp up | 2 dp | `OsLayout.icon` ÷ 2 |
| Bars | top and bottom rules | 1 dp | 0 | `OsStroke.hairline`, `OsColor.Line.subtle` |
| App bar rule | shows after content scrolls | 4 dp | 1 dp | `OsSpace.step1` |
| Empty build | mark centre | 40% of safe height | 1% | |

| Text | Role | Lines |
|---|---|---|
| Squadron title in the app bar (from a `SquadronHeader` feature) | `OsType.squadName` | 1 |
| Wordmark, when no feature supplies the header | `OsType.wordmarkLight` + `OsType.wordmark` | 1 |
| Back bar title | `OsType.heading` | 1 |
| Tab label, uppercase | `OsType.tabLabel` | 1 |
| Badge count, "99+" above 99 | `OsType.badge` | 1 |
| Menu item | `OsType.label` | 1 |

| Change | Motion | Duration | Easing |
|---|---|---|---|
| Tab switch | none | none | none |
| Press on tab or bar button | fill step `OsColor.Surface.secondary`, at once | none | none |
| Push | fade, then a 12 dp slide 40 ms later | fade 250 ms, slide 320 ms | `OsMotion.Easing.standard` |
| Back | fade and 12 dp slide | fade 120 ms, slide 250 ms | `OsMotion.Easing.standard` |
| Reduce motion on | slides become fades of the same length | | |
| First render, theme | none | none | none |

States to render: 0 tabs (mark only), 1 tab (no tab bar), 4 tabs with badge 3 and 120, pushed screen with back bar, menu open; at 360 × 800 dp and 412 × 915 dp; font scale 1.3. Render names: `shell-a360-day-<state>.png`, `shell-a412-day-<state>.png`.

Words the shell adds: the wordmark "OPEN" + "SQUADRON" (`OsType.wordmarkLight`, `OsType.wordmark`), "More" (menu button), "Back".
