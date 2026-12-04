# Push client (`opensquadron.push`)

Android push client, notification dispatcher, single-flight device registration, and debug test
push helper.

## Trust boundary

Push notifications are read-path convenience only. Tapping a notification opens
`opensquadron://s/<multisig>/p/<index>` (S10) or `opensquadron://s/<multisig>` (S05); the phone
still reads and compares the Squads accounts from two independent RPC endpoints and decodes the
proposal locally before any signature is possible.

## Optional Firebase without `google-services.json`

- `FirebasePush` queries FirebaseApp and FirebaseMessaging reflectively, so builds without
  `app/google-services.json` and without Firebase Messaging on the classpath compile cleanly and
  behave as push-off (`enabled = false`, `token() = null`).
- `PushService` matches the `AndroidManifest.xml` service entry (`android:enabled="${pushEnabled}"`)
  and exposes `handleNewToken` and `handleRemoteData` so FCM can delegate straight into it once
  the app build enables optional Firebase Messaging.

## Files

- `PushMessage.kt`: contract `PushPayload` / `PushType` parsing and strict Base58 / `U64` checks.
- `PushIntents.kt`: `ACTION_VIEW` `opensquadron://` intent builder, tap parser (both app-posted
  notifications and background FCM launcher extras), and `normalizeForNavigation`.
- `PushScope.kt`: persisted member/squadron/event recipient guard and once-per-version
  `POST_NOTIFICATIONS` prompt gate (`NotificationPermissionAsk`).
- `PushNotifier.kt`: `opensquadron` notification channel, token accent and monochrome mark icon,
  foreground suppression rules, `show`, `showLocal`, and `cancelShown`.
- `DeviceEndpoint.kt`: contract-validated HTTP client for `POST /v1/devices` and
  `DELETE /v1/devices/:id`.
- `PushRegistrar.kt`: single-flight per-squadron FCM registration with exponential backoff,
  persisted device ids (`PushDeviceStore`), and serialized logout cleanup (`closeServerSession`).
- `FirebasePush.kt`: optional reflective Firebase bridge and `ForegroundTracker`.
- `PushService.kt`: manifest service entry point and `PushRuntime` process hooks.
- `TestPush.kt`: debug-only test push builder and local notification poster using wording from
  `packages/decode/src/words/wording.json` with zero embedded fixture data.
