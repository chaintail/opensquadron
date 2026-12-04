# Notifications

Notifications are read-path projections. They contain no transaction bytes and cannot authorize a
signature. A phone follows the proposal link and re-reads and decodes accounts independently.
`notificationMessage` imports `describePush` from `@opensquadron/decode`, so every title and body
comes from the shared wording table. It produces the frozen `Notification` and `PushPayload` types.
Proposal indexes remain decimal strings, including indexes above JavaScript's integer range.

`NotificationStore` uses core's private SQLite connection. Its tables have their own names and do
not alter core's `user_version`. Device destinations belong to the registering wallet; repeating a
registration updates event subscriptions and returns the same id. Another wallet cannot take over
or delete the registration. The HTTP router checks a valid session and current chain membership
for registration and deletion. Deletion authorizes against the stored squadron. Registration
rejects unconfigured channels. An empty event list pauses notifications for that destination.

Events, observed transitions and destination deliveries are durable. A transition and its outbox
rows commit in the same SQLite transaction. Each subscribed destination gets one row; repeat polls
do not add another. Unsubscribing cancels pending deliveries for those types; deleting a device
cascades its deliveries. New subscriptions receive future events, without replaying saved history.
Successful deliveries are never retried. Failures back off from one second to one hour, independently
per destination. An abandoned claim becomes eligible after sixty seconds. Built-in HTTP sends time
out after ten seconds. The FCM access-token provider must also use a bounded timeout.

`Notifier.flush()` sends Telegram destinations before FCM, APNs and webhook destinations in each
batch. Failure on Telegram does not block FCM. SQLite claims prevent competing dispatchers from
sending the same pending row together. The transport guarantee is at least once: a process crash
after a provider accepts a message but before SQLite records success can repeat the message.
Providers do not offer a shared transactional acknowledgement. Webhook consumers should deduplicate
`X-OpenSquadron-Id`. Ordinary successful repeat polls send nothing.

## Senders

`createSinkFactory` binds each destination and contract payload to a `NotificationSink`. It accepts
an injected fetch function for offline tests. Secrets are supplied by the host environment through
the composition caller; none are stored with device registrations or printed on delivery failures.

- Telegram calls `sendMessage` with plain title/body text and the proposal HTTPS link. No user text
  is parsed as markup. The Bot API envelope must return `ok: true` before the delivery is recorded.
  Its wire body is the provider's `chat_id`/`text` format; the sink context carries `PushPayload`.
- FCM uses HTTP v1 with a project id and a fresh OAuth access-token callback. `message.data` is
  exactly `PushPayload`, whose values are strings, and the visible notification repeats its title
  and body. The response must contain a message name. Configure token refresh outside this module;
  a static access token expires and is insufficient for a long-lived deployment.
- Webhooks send exactly the serialized `PushPayload` as JSON. Only HTTPS origins explicitly
  approved by the operator are accepted. Redirects are rejected on all transports. Operators
  approve destinations they control and ensure their DNS and egress configuration remain trusted.
- SRV-10 supplies APNs behind `NotificationSink`; this task does not register an unavailable sink.

The webhook headers are `X-OpenSquadron-Timestamp` (Unix seconds), `X-OpenSquadron-Id` (stable event
hash) and `X-OpenSquadron-Signature` (`sha256=` followed by a hex HMAC). The authenticated bytes are
`timestamp + "." + id + "." + rawRequestBody`. Supply at least 32 bytes of server-held signing
material through `secretFor(device)`, preferably separate material per recipient. Receivers compare
the HMAC in constant time, reject timestamps outside their allowed clock skew and deduplicate ids.
Never deserialize and reserialize the body before verification. The timestamp changes on retry;
the event id does not.

Provider references: [Telegram sendMessage](https://core.telegram.org/bots/api#sendmessage) and
[FCM HTTP v1](https://firebase.google.com/docs/cloud-messaging/send/v1-api). These links describe the
wire protocols; live provider delivery has not been exercised by this task.
