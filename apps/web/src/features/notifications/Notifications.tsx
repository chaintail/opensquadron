/** S26: where alerts reach you, and for which events. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, KeyText, Sheet, Tag } from "@opensquadron/ui-web";
import { Link, useIdentity } from "../../app/index.ts";
import { Dots, Group, Head, Line, List, Notice, Page, RowSkeleton, StaleBanner, ToggleRow } from "../connect/bridge/ui.tsx";
import { notifyClient } from "./client.ts";
import type { LinkStart } from "./client.ts";
import { EVENTS, testLine } from "./store.ts";
import { hasSavedPrefs, usePrefs } from "./usePrefs.ts";

type Load = "loading" | "ready" | "error" | "off";

function LinkSheet({ open, onClose, onLinked }: { open: boolean; onClose: () => void; onLinked: (handle: string) => void }) {
  const [start, setStart] = useState<LinkStart | null>(null);
  const [failed, setFailed] = useState(false);
  const [done, setDone] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const linked = useRef(onLinked);
  linked.current = onLinked;

  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    setStart(null);
    setFailed(false);
    setDone(false);
    notifyClient.startLink().then(
      (s) => alive && setStart(s),
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
    };
  }, [open, attempt]);

  useEffect(() => {
    if (!open || !start || done) return undefined;
    let alive = true;
    const timer = setInterval(() => {
      notifyClient.checkLink(start.code).then(
        (s) => {
          if (alive && s.linked) {
            setDone(true);
            linked.current(s.handle);
          }
        },
        () => undefined,
      );
    }, 1500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [open, start, done]);

  useEffect(() => {
    if (!done) return undefined;
    const t = setTimeout(onClose, 1100);
    return () => clearTimeout(t);
  }, [done, onClose]);

  return (
    <Sheet open={open} onClose={onClose} label="Link Telegram" title="Link Telegram" testId="s26-link-sheet">
      {failed ? (
        <div className="ob-stack">
          <Line tone="stop" testId="s26-link-failed">The link did not start.</Line>
          <Button small onClick={() => setAttempt((n) => n + 1)}>Try again</Button>
        </div>
      ) : (
        <ol className="ob-steps">
          <li>
            <span className="os-t-placard">Open the bot</span>
            <Button wide disabled={!start} onClick={() => start && window.open(start.botUrl, "_blank", "noopener,noreferrer")} testId="s26-telegram-open">Open the bot</Button>
          </li>
          <li>
            <span className="os-t-placard">Code</span>
            {start ? <div className="ob-code"><KeyText value={start.code} full testId="s26-telegram-code" /></div> : <div className="ob-code"><span className="ob-skel ob-skel--w1" /></div>}
          </li>
          <li>
            <span className="os-t-placard">Send the code to the bot</span>
            {done ? (
              <Line tone="pass" testId="s26-link-done" live>Linked</Line>
            ) : (
              <p className="ob-note os-t-caption" role="status" data-testid="s26-link-waiting">
                <Dots />
                <span>Waiting for the bot</span>
              </p>
            )}
          </li>
        </ol>
      )}
    </Sheet>
  );
}

export function Notifications() {
  const { prefs, change } = usePrefs();
  const { identity } = useIdentity();
  const signer = identity.mode === "wallet";
  const [load, setLoad] = useState<Load>(() => (hasSavedPrefs() ? "ready" : "loading"));
  const [stale, setStale] = useState(false);
  const [linking, setLinking] = useState(false);
  const [testing, setTesting] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const refresh = useCallback(() => {
    setStale(false);
    notifyClient.status().then(
      (s) => {
        if ("off" in s) return setLoad("off");
        change((p) => ({ ...p, telegram: s.linked ? { linked: true, handle: s.handle } : { linked: false, handle: null } }));
        setLoad("ready");
      },
      () => {
        setLoad((l) => (l === "loading" ? "error" : l));
        setStale(true);
      },
    );
  }, [change]);
  useEffect(() => {
    // The screen reads the server once per visit; saved choices paint first.
    refresh();
  }, [refresh]);

  const test = async () => {
    setTesting(true);
    const at = Date.now();
    let ok = false;
    try {
      ok = (await notifyClient.sendTest()).delivered;
    } catch {
      ok = false;
    }
    setNow(at);
    change((p) => ({ ...p, test: { at, ok } }));
    setTesting(false);
  };

  const unlink = () => {
    void notifyClient.unlink().then(
      () => change((p) => ({ ...p, telegram: { linked: false, handle: null }, test: null })),
      () => setStale(true),
    );
  };

  const t = prefs.telegram;
  return (
    <Page testId="s26">
      <Head title="Notifications" />

      {stale && load === "ready" ? (
        <StaleBanner onRetry={refresh} testId="s26-stale"><Tag id="stale" /> Notifications did not refresh.</StaleBanner>
      ) : null}

      {load === "loading" ? (
        <>
          <Group title="Channels"><RowSkeleton rows={1} testId="s26-loading" /></Group>
          <Group title="Events"><RowSkeleton rows={EVENTS.length} /></Group>
        </>
      ) : null}

      {load === "error" ? (
        <Notice tone="stop" testId="s26-error" title="Notifications did not load." body="Check your connection, then try again." action={<Button onClick={() => { setLoad("loading"); refresh(); }}>Try again</Button>} />
      ) : null}

      {load === "off" ? <Notice testId="s26-off" title="Alerts are not turned on for this server." /> : null}

      {load === "ready" ? (
        <>
          <Group title="Channels">
            <div className="os-card ob-channel" data-testid="s26-telegram">
              <span className="ob-row__main" style={{ width: "100%" }}>
                <span className="os-t-label">Telegram</span>
                <span className="os-t-caption os-muted" data-testid="s26-telegram-state">{t.linked ? `Linked to ${t.handle}` : "Not linked"}</span>
              </span>
              {!t.linked && !signer ? <Link to="/connect" className="os-t-caption ob-link" data-testid="s26-telegram-connect">Connect a wallet first</Link> : null}
              {t.linked ? (
                <div className="ob-actions" style={{ width: "100%" }}>
                  <Button disabled={testing} onClick={() => void test()} testId="s26-telegram-test">Send test</Button>
                  <Button onClick={unlink} testId="s26-telegram-unlink">Unlink</Button>
                </div>
              ) : (
                <Button tone="primary" wide disabled={!signer} onClick={() => setLinking(true)} testId="s26-telegram-link">Link Telegram</Button>
              )}
              {t.linked && prefs.test ? (
                prefs.test.ok ? (
                  <Line tone="pass" testId="s26-telegram-result" live>{testLine(prefs.test, now)}</Line>
                ) : (
                  <Line tone="stop" testId="s26-telegram-result" live>Telegram did not accept the message. Link again.</Line>
                )
              ) : null}
            </div>
          </Group>

          <Group title="Events">
            <List label="Events">
              {EVENTS.map((e) => (
                <ToggleRow
                  key={e.id}
                  label={e.label}
                  on={prefs.events[e.id]}
                  onChange={(on) => change((p) => ({ ...p, events: { ...p.events, [e.id]: on } }))}
                  testId={`s26-event-${e.id}`}
                />
              ))}
            </List>
          </Group>
        </>
      ) : null}

      <LinkSheet
        open={linking}
        onClose={() => setLinking(false)}
        onLinked={(handle) => change((p) => ({ ...p, telegram: { linked: true, handle }, test: null }))}
      />
    </Page>
  );
}
