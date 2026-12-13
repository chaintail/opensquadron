# Notification consent and delivery

Notifications cannot authorize a transaction. The app must re-read and decode accounts before a user acts. The internal `Notification` and `PushPayload` preserve the shared wording and decimal proposal index. Telegram and APNs show generic copy to keep detailed event text off a lock screen.

## Pair a private Telegram chat

The server operator configures the bot, its public username and a separate high-entropy webhook secret. Telegram must be able to reach the HTTPS endpoint `/v1/notify/telegram/webhook` directly, without an Access redirect. During an authorized setup select ordinary message updates and provide the same secret as the [Telegram webhook secret](https://core.telegram.org/bots/api#setwebhook). Never log headers, update bodies, device tokens, verification codes, pending links or bot API URLs.

1. `GET /v1/notify/telegram/availability` is public and returns only channel availability and the configured bot username. Every management request below requires a valid wallet session. `GET /v1/notify/telegram?multisig=…` returns only that owner's settings. It never returns a chat ID.
2. After event selection, `POST /v1/notify/telegram/link` with `multisig` and `events` verifies current membership. It creates a random single-use ticket and [private bot link](https://core.telegram.org/bots/features#deep-linking). The ticket expires with the session or after five minutes, whichever comes first. Pending challenges live only in memory. Keep this exchange on one worker. Restarting invalidates pending links.
3. A matching private `/start` from an authenticated Telegram update allows the server to return a protected code through the [webhook response](https://core.telegram.org/bots/api#making-requests-when-getting-updates). Forwarded, group, stale and bot messages cannot prove ownership. Telegram does not report success of an inline reply. If no code arrives, cancel and start again.
4. `POST /v1/notify/telegram/verify` takes `multisig`, `ticket` and the eight-digit `code`. The challenge belongs to the initiating wallet and session. The code expires after five attempts or one successful verification. Review the returned event choices.
5. Only `POST /v1/notify/telegram/confirm` with the original `multisig`, `ticket`, exact `events` and `consent: true` enrolls a chat. It rechecks membership. An existing subscription for this wallet and squadron is replaced atomically. Raw Telegram registrations at `/v1/devices` are refused.
6. Cancel a pending request with `DELETE /v1/notify/telegram/link` using `multisig` and `ticket`. Revoke from the app with `DELETE /v1/notify/telegram` using `multisig`. The owner can revoke after leaving the squadron. A verified chat can send `/stop` to remove its active subscriptions for this bot.

The private destination and selected events are stored in the server's protected SQLite database. Telegram receives the destination and the squadron and proposal identifiers in the link button. Chat settings and receipts never show another wallet's destination. A legacy registration without verified consent cannot send.

## Delivery and recovery

For a registered device, send `DELETE /v1/devices/{id}` using the owner’s session.
Before registering an Apple or Firebase device, the app can retain a SHA-256 digest of the
exact UTF-8 target string in protected storage. Hash the lowercase APNs hex text, without
decoding it first. This lets the owner recover if registration succeeded but the response
was lost and the device token has since rotated.

Use `POST /v1/devices/revoke` with a member session and JSON fields `multisig`,
`channel` (`apns` or `fcm`) and `targetSha256` (64 lowercase hex characters).
This idempotent operation returns 204 for a valid request, including an absent match.
It only affects that wallet, squadron, channel and exact target. An owner can remove
their own destination after leaving the squadron or after the channel goes offline.
The digest is sensitive and belongs outside logs and analytics.

- Only configured channels are exposed. APNs requires a validated lowercase byte token and matching environment, team and topic. See [Apple transport](../notify-apns/README.md). Telegram binds consent to a specific bot account.
- At dispatch, recheck current membership and the database claim before a private alert leaves the queue. A confirmed departure removes this subscription. An unavailable reader delays delivery. Unsubscribing from an event or removing a destination cancels pending work. A request already accepted by a provider cannot be recalled.
- Events and destination deliveries are written with the observed transition. Claims expire after 60 seconds. A successful acknowledgment suppresses repeats. A crash between acceptance and acknowledgment may cause a duplicate. APNs receives the same collapse ID on retries. Private requests expire after one hour or eight attempts. Provider backoff floors apply. Invalid tokens are retired only for registrations no newer than the provider's invalidation.
- FCM binds a registration to one Firebase project. A project change or legacy unbound registration requires fresh consent. The HTTP v1 sender uses [data messages](https://firebase.google.com/docs/cloud-messaging/customize-messages/set-message-type) with only `type`, `multisig` and optional decimal `index`. [Android TTL](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-lifespan) is the remaining queue lifetime. Android checks the account before posting generic local copy. Older clients that require title or body ignore the event. No notification block, financial wording, action or URL reaches Firebase. [Unregistered tokens](https://firebase.google.com/docs/cloud-messaging/error-codes) are retired after a provider acknowledgment.
- Approved HTTPS webhooks use the exact JSON payload. Verify `X-OpenSquadron-Signature` as `sha256=` plus hex HMAC-SHA256 over `timestamp + "." + id + "." + rawRequestBody`, with the Unix seconds and ID headers `X-OpenSquadron-Timestamp` and `X-OpenSquadron-Id`. Reject stale timestamps, compare in constant time and deduplicate by ID. Use operator-controlled origins and separate secrets of at least 32 bytes.

Run `node --test --test-concurrency=1 apps/server/src/{notify,notify-apns,watcher}/*.test.ts` in Bash with Node 24. The tests use synthetic private chats, temporary keys, Unix sockets, disposable databases and mock provider responses. They do not establish live bot configuration, APNs acceptance or device delivery.
