/** Event selections are local. A Telegram action requires a fresh status for the connected wallet. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, KeyText, Sheet } from "@opensquadron/ui-web";
import { Link, useIdentity, useSettings } from "../../app/index.ts";
import { Dots, Group, Head, Line, List, Page, RowSkeleton, ToggleRow } from "../connect/bridge/ui.tsx";
import { getNotifyClient } from "./client.ts";
import type { LinkStart, NotifyClient } from "./client.ts";
import { EVENTS, testLine } from "./store.ts";
import { usePrefs } from "./usePrefs.ts";

type Preferences = ReturnType<typeof usePrefs>;
type ChannelState =
  | { kind: "loading" }
  | { kind: "off" }
  | { kind: "error" }
  | { kind: "ready"; client: NotifyClient; handle: string | null };

function LinkSheet({ client, onLinked }: { client: NotifyClient; onLinked: (client: NotifyClient, handle: string) => void }) {
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState<LinkStart | null>(null);
  const [failed, setFailed] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const current = useRef(0);

  // Only start a new link after an explicit click. Closing the sheet invalidates the whole attempt.
  const begin = async () => {
    const request = ++current.current;
    setOpen(true);
    setFailed(false);
    setStart(null);
    setWaiting(true);
    try {
      const code = await client.startLink();
      if (request === current.current) setStart(code);
    } catch {
      if (request === current.current) setFailed(true);
    } finally {
      if (request === current.current) setWaiting(false);
    }
  };
  useEffect(() => () => { current.current++; }, []);

  useEffect(() => {
    if (!open || !start || failed) return;
    const request = current.current;
    const until = Date.now() + 90_000;
    let timer: ReturnType<typeof setTimeout>;
    let closed = false;
    const poll = async () => {
      try {
        const status = await client.checkLink(start.code);
        if (closed || request !== current.current) return;
        if (status.linked) {
          onLinked(client, status.handle);
          return;
        }
        if (status.off || Date.now() >= until) setFailed(true);
        else timer = setTimeout(poll, 1500);
      } catch {
        if (!closed && request === current.current) setFailed(true);
      }
    };
    timer = setTimeout(poll, 1500);
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [client, start, open, onLinked, failed]);

  return (
    <>
      <Button tone="primary" wide onClick={() => void begin()} disabled={waiting} testId="s26-telegram-link">
        {client.preview ? "Preview linking" : "Link Telegram"}
      </Button>
      <Sheet open={open} onClose={() => { current.current++; setOpen(false); setWaiting(false); }} label="Link Telegram" title="Link Telegram" testId="s26-link-sheet">
        <div className="ob-sheet">
          {failed ? (
            <>
              <Line tone="stop" testId="s26-link-failed" live>Couldn’t confirm the link. Try again for a new code.</Line>
              <Button onClick={() => void begin()}>Try again</Button>
            </>
          ) : (
            <>
              {client.preview ? (
                <Line>Preview only. The example link will complete automatically.</Line>
              ) : (
                <>
                  <Line>Open the Telegram bot and send it this one-time code.</Line>
                  {start && <a className="os-btn os-btn--line" href={start.botUrl} rel="noopener noreferrer" target="_blank" data-testid="s26-telegram-open">Open Telegram</a>}
                </>
              )}
              <div className="ob-code">
                {start ? <KeyText value={start.code} full testId="s26-telegram-code" /> : <span className="ob-skel ob-skel--w1" />}
              </div>
              <Line live testId="s26-link-waiting"><Dots /> {start ? "Waiting for confirmation…" : "Getting a code…"}</Line>
            </>
          )}
        </div>
      </Sheet>
    </>
  );
}

function Telegram({ wallet, scope, prefs, change }: Preferences & { wallet: string }) {
  const { settings } = useSettings();
  const [state, setState] = useState<ChannelState>({ kind: "loading" });
  const [busy, setBusy] = useState<"test" | "unlink" | null>(null);
  const [unlinkFailed, setUnlinkFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const controller = useRef<AbortController | null>(null);

  const setChannel = useCallback((client: NotifyClient, handle: string | null) => {
    change((p) => ({
      ...p,
      telegram: { linked: handle !== null, handle },
      test: handle && p.telegram.handle === handle ? p.test : null,
    }));
    setState({ kind: "ready", client, handle });
    setUnlinkFailed(false);
  }, [change]);

  useEffect(() => {
    const next = new AbortController();
    controller.current = next;
    const { signal } = next;
    const read = async () => {
      try {
        const client = await getNotifyClient(scope, settings.serverUrl, wallet, signal);
        if (signal.aborted) return;
        const status = await client?.status();
        if (signal.aborted) return;
        if (!client || !status || ("off" in status && status.off)) {
          setState({ kind: "off" });
        } else setChannel(client, status.linked ? status.handle : null);
      } catch {
        if (!signal.aborted) setState({ kind: "error" });
      }
    };
    void read();
    return () => next.abort();
  }, [scope, settings.serverUrl, wallet, retry, setChannel]);

  if (state.kind === "loading") return <RowSkeleton rows={1} testId="s26-loading" />;
  if (state.kind === "off") {
    return (
      <div className="os-card ob-channel" data-testid="s26-off">
        <span className="os-t-label">Telegram unavailable</span>
        <Line>{settings.serverUrl ? "This server doesn’t offer Telegram for this wallet." : "No OpenSquadron server is configured."}</Line>
        <Link className="ob-link os-t-label" to="/settings">Connection settings</Link>
      </div>
    );
  }
  if (state.kind === "error") {
    return (
      <div className="os-card ob-channel" data-testid="s26-error">
        <span className="os-t-label">Telegram</span>
        {prefs.telegram.linked && <Line testId="s26-stale">Last known link {prefs.telegram.handle}</Line>}
        <Line tone="review" live>Couldn’t check your Telegram link. Check your connection and try again.</Line>
        <Button onClick={() => { setState({ kind: "loading" }); setRetry((n) => n + 1); }}>Try again</Button>
      </div>
    );
  }
  const { client, handle } = state;
  const act = async (action: "test" | "unlink") => {
    const signal = controller.current?.signal;
    if (busy || !handle || !signal || signal.aborted) return;
    setBusy(action);
    setUnlinkFailed(false);
    if (action === "test") {
      const { delivered } = await client.sendTest().catch(() => ({ delivered: false }));
      if (!signal.aborted) change((p) => p.telegram.handle === handle ? { ...p, test: { at: Date.now(), ok: delivered } } : p);
    } else {
      try {
        await client.unlink();
        if (!signal.aborted) setChannel(client, null);
      } catch {
        if (!signal.aborted) setUnlinkFailed(true);
      }
    }
    if (!signal.aborted) setBusy(null);
  };

  return (
    <div className="os-card ob-channel" data-testid="s26-telegram">
      <span className="ob-row__main">
        <span className="os-t-label">Telegram</span>
        <span className="os-t-body-small os-muted" role="status" data-testid="s26-telegram-state">
          {handle ? `${client.preview ? "Preview linked" : "Linked"} to ${handle}` : "Not linked"}
        </span>
      </span>
      {client.preview && <Line testId="s26-preview">Preview only. No Telegram messages are sent.</Line>}
      {handle ? (
        <>
          <div className="ob-actions">
            <Button disabled={!!busy} onClick={() => void act("test")} testId="s26-telegram-test">
              {busy === "test" ? "Testing…" : client.preview ? "Preview test" : "Send test"}
            </Button>
            <Button disabled={!!busy} onClick={() => void act("unlink")} testId="s26-telegram-unlink">
              {busy === "unlink" ? "Unlinking…" : "Unlink"}
            </Button>
          </div>
          {unlinkFailed ? (
            <Line tone="stop" live testId="s26-unlink-error">Couldn’t unlink Telegram. Check your connection and try again.</Line>
          ) : prefs.test && prefs.telegram.handle === handle && (
            <Line tone={prefs.test.ok ? "pass" : "stop"} testId="s26-telegram-result" live>
              {!prefs.test.ok ? "Couldn’t confirm the test. Check the link and try again." :
                client.preview ? "Preview test complete." : testLine(prefs.test, Date.now())}
            </Line>
          )}
        </>
      ) : (
        <LinkSheet client={client} onLinked={setChannel} />
      )}
    </div>
  );
}

export function Notifications() {
  const record = usePrefs();
  const { prefs, change, scope, persistent } = record;
  const { identity } = useIdentity();
  const storage = identity.mode === "wallet" ? "Saved locally for this wallet." :
    identity.mode === "watch" ? "Saved locally for this watched address." : "Saved on this device only.";
  return (
    <Page testId="s26">
      <Head title="Notifications" />
      <Group title="Channels">
        {identity.mode === "wallet" ? (
          <Telegram key={scope} wallet={identity.key} {...record} />
        ) : (
          <div className="os-card ob-channel" data-testid="s26-telegram">
            <span className="os-t-label">Telegram</span>
            <Line>{identity.mode === "watch" ? "Watch mode can’t manage Telegram links." : "Connect a wallet to check Telegram availability."}</Line>
            <Link to="/connect" className="os-btn os-btn--line" data-testid="s26-telegram-connect">Connect a wallet</Link>
          </div>
        )}
      </Group>
      <Group title="Events">
        <p className="ob-lede os-t-body-small" data-testid="s26-local">
          {persistent ? storage : "Storage unavailable. Changes last until you reload."} These choices don’t start notifications.
        </p>
        <List label="Events">
          {EVENTS.map((event) => (
            <ToggleRow
              key={event.id}
              label={event.label}
              on={prefs.events[event.id]}
              onChange={(on) => change((p) => ({ ...p, events: { ...p.events, [event.id]: on } }))}
              testId={`s26-event-${event.id}`}
            />
          ))}
        </List>
      </Group>
    </Page>
  );
}
