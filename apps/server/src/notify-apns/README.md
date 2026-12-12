# Apple push transport

This module accepts a previously authorized destination and one queued notification. It never accepts a link, transaction, action, price, proposal text or user-supplied display copy as part of the outgoing payload. The operating system receives a generic alert. The app uses the validated fields to derive its own local route and re-read the proposal before displaying detail.

```json
{
  "aps": { "alert": { "title": "OpenSquadron", "body": "Open the app to review an update." } },
  "osq": { "type": "proposal.new", "multisig": "<base58 squadron>", "index": "42" }
}
```

`index` is an optional decimal u64 string. Device targets are lowercase hexadecimal byte strings of variable length, capped at 512 bytes. Environment, team and topic define a registration scope. Record it when enrolling a device. Missing or mismatched scopes fail closed. Scope excludes the key ID so rotating a signing key within one team does not invalidate consent.

The server-side parser accepts all five settings together, otherwise it rejects partial configuration. Leave all five absent to disable APNs.

| Setting | Meaning |
| --- | --- |
| `APNS_ENVIRONMENT` | `sandbox` for development, `production` for TestFlight and App Store builds |
| `APNS_TOPIC` | Exact app bundle identifier |
| `APNS_TEAM_ID`, `APNS_KEY_ID` | Ten-character uppercase Apple identifiers |
| `APNS_PRIVATE_KEY_BASE64` | Canonical base64 of the PEM signing key, injected by the operator's secret store |

Use separate configurations for development and production. Never log a token, JWT, response body or signing key. A successful send means APNs accepted the request. Verify delivery, revocation and safe navigation separately on a consenting device in each environment.

The transport uses a reusable [HTTP/2 connection](https://developer.apple.com/documentation/usernotifications/establishing-a-connection-to-apns) and rotates an [ES256 provider token](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns) after 45 minutes. Retries keep the [collapse identifier and original expiration](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns). The queue must honor the returned retry floor and conditionally retire invalid tokens. [Apple's response guidance](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns) governs throttling, terminal responses and invalidation timestamps.

Run `node --test apps/server/src/notify-apns/*.test.ts` from the repository root. The tests generate temporary keys in memory and use mocked HTTP/2 streams. No provider connection or device delivery is exercised.
