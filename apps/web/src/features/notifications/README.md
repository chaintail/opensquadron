# Private Telegram alerts

Existing local event choices are defaults for new setups. Changing them never edits
a saved subscription. The Telegram flow offers the four proposal events supported
by the server. Position health remains a local preference.

1. Connect a signing wallet and open Notifications. The app checks Telegram
   availability without sending an account or a cookie. A custom server cannot
   receive a signed proof. RPC reads remain available.
2. Sign in to member services after checking the wallet, server and network.
   The [member session](../connect/member-session.md) lasts at most ten minutes.
3. Choose a squadron from the roster or enter its full address. An address still
   works for managing a connection after leaving that squadron.
4. Choose events, request a private link and check the bot username. Press Start
   only in the intended private chat. Enter the eight-digit code in the same tab.
   Never share a code or link. Opening the link or verifying a code alone does
   not register a chat.
5. Review the wallet, squadron and events. Confirm consent and turn on alerts.
   Changing alerts repeats verification and replaces the previous connection
   for the same wallet and squadron. A lost confirmation response prompts a
   fresh status check before any retry.

Telegram receives a chat identifier and a squadron or proposal URL. Alerts use
generic copy. The browser receives no chat identifier and stores no proof,
session token, link, code or subscription result in persistent browser storage.
Sign-out ends access in this tab. To stop delivery, remove the connection
in Notifications or send `/stop` in the private bot chat to disable all
subscriptions for that chat on the bot.

## Offline verification

The preview client loads only when a development screen scenario explicitly
installs it. Ordinary development and production use the same signed flow.
`connect/e2e/memberSession.spec.ts` exercises the app with temporary keys,
a local wallet, intercepted RPC and server replies, and blocked external links.
`notifications/e2e/s26.spec.ts` checks the isolated screen fixture and local
preferences. Neither suite contacts Telegram or enrolls a real destination.
