# S26 Notifications

Apps: web desktop, web 390, Android. Builders: WEB-03 (`apps/web/src/features/notifications/`), A-07 (`feature/notifications/`). Telegram is P0; push is P1 (FCM joins when gate G-A1 (e) passes); webhook is listed with its own priority; email is P2 and absent.

## Design intent

1. A signer chooses where alerts reach them and for which events.
2. First: the channels with their state, Telegram at the top with "Link Telegram".
3. The primary action is "Link Telegram" until linked, then "Send test".
4. Never show a channel toggle for a channel that is not built, and never send to a channel that is not linked.
5. It should read like a radio panel: channels on top, the events below as switches.

## Numeric targets

| Element | Property | Desktop 1280 × 800 | Web 390 × 844 | Android 360 × 800 dp | Tolerance | Token role |
|---|---|---|---|---|---|---|
| Channels card | top edge, fraction of window height | ≤ 0.22 | ≤ 0.20 | ≤ 0.20 | 0.01 | |
| Toggle row | height | ≥ 48 px | ≥ 56 px | ≥ 56 dp | 0 | `layout.touchTarget` |
| Event toggles | count in Cut 1 | 5 (new proposal, approval, unlocked, executed, position health) | 5 | 5 | none | |
| Column | width | ≤ `layout.readingMax` | full | full | 2 | |
| Link code | lines | 1 | 1 | 1 | none | `type.mono` |

## Must not change

- Event names match the push wording table (`push.*` in `wording.json`).
- The Settings row "Notifications" summary reads from this screen's state.

## Layout structure

- Head: title "Notifications" (pushed from Settings on phones).
- **Channels** card:
  - "Telegram": state "Not linked" with "Link Telegram" (filled); linked: "Linked to @handle" and a "Send test" text button and "Unlink".
  - "Push" (Android, when built): toggle, state line "This phone".
  - "Webhook" (web, when built): URL input and "Send test".
- **Link Telegram** sheet: step 1 "Open the bot" (button opens t.me link), step 2 the one-time code in `type.mono` with copy, step 3 "Send the code to the bot"; the sheet turns to "Linked" when the server confirms.
- **Events** card: toggles "New proposal", "Approval", "Unlocked to execute", "Executed", "Position health"; agent and policy events arrive with Cut 3 and are absent until then.
- Test result line under the channel: "Test sent 14:02" or "Telegram did not accept the message. Link again."

## Type roles

| Text | Role | Lines allowed | Figures | Notes |
|---|---|---|---|---|
| "Notifications" | `type.title` | 1 | | |
| Channel and event names | `type.label` | 1 | | |
| State lines | `type.caption` | 1 | | |
| Link code | `type.mono` | 1 | | |

## Data

- `DeviceRegistration` (`multisig`, `channel`), `NotificationChannel`, `PushType` for event names, `Notification` for the test result.

## States to render

Not linked, linking (sheet with code), linked, test sent, test failed, push on (Android), loading, 320 px, font scale 1.3.

## Motion

Shared table in README. Toggle thumbs move over `motion.fastMs`.

## On-screen words

"Notifications", "Channels", "Telegram", "Not linked", "Link Telegram", "Linked to @handle", "Send test", "Unlink", "Push", "This phone", "Webhook", "URL", "Open the bot", "Code", "Copy", "Send the code to the bot", "Waiting for the bot", "Linked", "Events", "New proposal", "Approval", "Unlocked to execute", "Executed", "Position health", "Test sent 14:02", "Telegram did not accept the message. Link again.".

## Test ids

`s26`, `s26-telegram`, `s26-telegram-link`, `s26-telegram-code`, `s26-telegram-test`, `s26-telegram-unlink`, `s26-push`, `s26-webhook`, `s26-event-new`, `s26-event-approval`, `s26-event-unlocked`, `s26-event-executed`, `s26-event-health`.

## Renders

`S26-1280-day-default.png`, `S26-1280-night-default.png`, `S26-390-day-default.png`, `S26-390-night-default.png`, `S26-a360-day-default.png`, `S26-a412-night-default.png`, `S26-390-day-linking.png`, `S26-390-day-linked.png`, `S26-390-day-test-failed.png`, `S26-320-day-default.png`, `S26-a360-day-scale130.png`.

## Open decisions

None.

## Reviewer handoff

Pass "Numeric targets", "Must not change", "Type roles" and "Renders" of this file unchanged.
