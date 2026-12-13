/** S27 AI apps: the server address, how to sign in, the apps paired with you, and what they may call. */
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Tag, ToneTag, age } from "@opensquadron/ui-web";
import type { PairedClient } from "@opensquadron/contracts";
import { Link, useIdentity, useSettings } from "../../app/index.ts";
import { Group, Head, Line, List, Notice, Page, RosterSkeleton, StaleBanner } from "../connect/bridge/ui.tsx";
import { useConnections } from "./usePaired.ts";
import { memberUnavailable } from "../connect/MemberSessionProvider.tsx";
import { addressParts, cssMs, endpointOf, pairedAt, SCOPE_WORDS } from "./model.ts";
import { HoldRemove } from "./HoldRemove.tsx";
import { Segmented } from "./Segmented.tsx";
import { Tools } from "./Tools.tsx";
import "./mcp.css";

const COPIED_MS = 2000;

/** Puts text on the clipboard; true when it got there. */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // An insecure page or a refused permission: try the old way before giving up.
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

function useCopy(text: string): { copied: boolean; copy: () => void } {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const t = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = useCallback(() => {
    void writeClipboard(text).then((ok) => setCopied(ok));
  }, [text]);
  return { copied, copy };
}

function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

const rootMs = (name: string, fallback: number) => cssMs(getComputedStyle(document.documentElement).getPropertyValue(name), fallback);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function AddressCard({ address }: { address: string }) {
  const { copied, copy } = useCopy(address);
  return (
    <div className="os-card s27-card s27-address-card" data-testid="s27-address-card">
      <span className="os-t-placard">Server address</span>
      <div className="s27-address-row">
        <p className="os-t-mono s27-address" data-testid="s27-address">
          {addressParts(address).map((part, i) => (
            <span key={i}>
              {part}
              <wbr />
            </span>
          ))}
        </p>
        <Button tone="primary" small glyph={copied ? "check" : "copy"} className="s27-copy" onClick={copy} testId="s27-copy" aria-label={copied ? "Copied" : "Copy"}>
          {copied ? "Copied" : "Copy"}
        </Button>
        <span className="os-sr" role="status">{copied ? "Copied" : ""}</span>
      </div>
    </div>
  );
}

const localCommand = "node packages/mcp/src/local/cli.ts --http --port 8787";

function LocalSetup() {
  const { copied, copy } = useCopy(localCommand);
  return (
    <div className="s27-code-panel" data-testid="s27-local">
      <span className="os-t-label">Explore a saved squadron</span>
      <p className="os-t-body s27-hint">The nine Read tools use an offline snapshot. It needs no wallet and cannot make proposals.</p>
      <p className="os-t-body">Open the OpenSquadron folder in a terminal with Node 24. Run <code className="os-t-mono-small">npm ci --ignore-scripts</code> once, then start the reader.</p>
      <div className="s27-codebox">
        <code className="os-t-mono-small s27-code">{localCommand}</code>
        <Button small glyph={copied ? "check" : "copy"} onClick={copy} testId="s27-copy-command">{copied ? "Copied" : "Copy command"}</Button>
      </div>
      <p className="os-t-body">In your local assistant, choose Streamable HTTP and enter <code className="os-t-mono-small">http://127.0.0.1:8787/mcp</code>.</p>
      <p className="os-t-body s27-hint">A foreground terminal shows a private token once. Paste it only into the bearer token field. Keep it out of chat. Press Ctrl+C to end access.</p>
    </div>
  );
}

function SignIn({ available }: { available: boolean }) {
  const [mode, setMode] = useState("wallet");
  return (
    <div className="os-card s27-card" data-testid="s27-signin">
      <span className="os-t-placard">Connect an app</span>
      {available && <Segmented
        label="Connection type" testId="s27-mode" value={mode} onChange={setMode}
        segments={[{ value: "wallet", label: "With wallet" }, { value: "code", label: "Local preview" }]}
      />}
      {available && mode === "wallet" ? <>
        <ol className="s27-steps" data-testid="s27-steps">
          {["Copy the server address", "Add it to your AI app", "Review wallet access"].map((text, i) => (
            <li key={text} className="os-t-body s27-step">
              <span className="os-t-mono-small s27-step__no">{i + 1}</span>{" "}
              <span>{text}</span>
            </li>
          ))}
        </ol>
        <p className="os-t-body s27-hint">Check the app and squadron before signing. Read includes drafts for wallet review. Propose requires an active agent and your confirmation on eligible drafts. Members vote and execute.</p>
      </> : <LocalSetup />}
    </div>
  );
}

function AppRow({ app, now, busy, leaving, failed, onRemove }: { app: PairedClient; now: number; busy: boolean; leaving: boolean; failed: boolean; onRemove: () => void }) {
  return (
    <li className={leaving ? "s27-app is-leaving" : "s27-app"} data-testid={`s27-client-${app.clientId}`}>
      <div className="s27-app__clip">
        <div className="s27-app__row">
          <div className="s27-app__main">
            <div className="s27-app__name">
              <span className="os-t-label"><bdi>{app.name}</bdi></span>
              <span className="s27-tags">
                {app.scopes.map((s) => (
                  <ToneTag key={s} tone={s === "write" ? "review" : "ink"} glyph={null}>{SCOPE_WORDS[s]}</ToneTag>
                ))}
              </span>
            </div>
            <div className="s27-app__facts os-t-mono-small">
              <span>Paired {pairedAt(app.pairedAt)}</span>
              {app.lastCallAt === null ? <span>No calls yet</span> : <span>Last call {age(Math.max(0, now - app.lastCallAt))}</span>}
              <span title={app.clientId}>ID {app.clientId.slice(0, 5)}…{app.clientId.slice(-5)}</span>
            </div>
            {failed ? <Line tone="stop" testId={`s27-client-failed-${app.clientId}`} live>Could not remove.</Line> : null}
          </div>
          <HoldRemove name={app.name} busy={busy} onConfirm={onRemove} testId={`s27-client-remove-${app.clientId}`} />
        </div>
      </div>
    </li>
  );
}

export function AiApps() {
  const { settings } = useSettings();
  const connections = useConnections(settings.serverUrl);
  // Replace all pending controls on a change of wallet, session or destination.
  return <Connections key={JSON.stringify(connections.scope)} address={endpointOf(settings.serverUrl)} connections={connections} />;
}

function Connections({ address, connections }: { address: string; connections: ReturnType<typeof useConnections> }) {
  const { identity } = useIdentity();
  const { session, preview, client, query, discovery, scope } = connections;
  const cache = useQueryClient();
  const now = useNow(30_000);
  const signer = identity.mode === "wallet";
  const supported = address !== "" && (preview || session.state !== "off");
  const verified = supported && (preview || (discovery.data === address && !discovery.isError));
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Set<string>>(new Set());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);

  const toggle = (set: Set<string>, id: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  };
  const drop = useCallback((id: string) => cache.setQueryData<PairedClient[]>(scope, (old) => (old ?? []).filter((c) => c.clientId !== id)), [cache, scope]);

  const removeApp = async (id: string) => {
    if (!client) return;
    setBusy((s) => toggle(s, id, true));
    setFailed((s) => toggle(s, id, false));
    try {
      await client.remove(id);
      if (!alive.current) return;
      await cache.cancelQueries({ queryKey: scope, exact: true });
      if (!alive.current) return;
      setLeaving((s) => toggle(s, id, true));
      // The content fades over `motion.fastMs`, then the row collapses over `motion.normalMs`.
      await sleep(rootMs("--motion-fast", 120) + rootMs("--motion-normal", 250));
      if (alive.current) {
        drop(id);
        void query.refetch();
      }
    } catch {
      if (!alive.current) return;
      void query.refetch();
      setFailed((s) => toggle(s, id, true));
    } finally {
      setLeaving((s) => toggle(s, id, false));
      if (alive.current) setBusy((s) => toggle(s, id, false));
    }
  };

  const apps = query.data ?? [];
  const loading = !!client && query.isPending;
  const stale = query.isError && query.data !== undefined;
  const refresh = () => void query.refetch();

  return (
    <Page testId="s27">
      <Head title="AI apps" action={session.state === "active"
        ? <Button small onClick={session.signOut} testId="s27-sign-out">Sign out</Button> : undefined} />
      <div className="s27-cols">
        <div className="s27-main">
          {!supported ? (
            <Notice testId="s27-no-server" title="Could not read paired apps." body={memberUnavailable(session.reason)}
              action={<Link to="/settings?help=server" className="os-btn os-btn--line">Server setup</Link>} />
          ) : verified ? <AddressCard address={address} />
            : discovery.isPending ? <RosterSkeleton rows={1} testId="s27-discovery-loading" /> : (
              <Notice testId="s27-unverified" title="Couldn’t verify the AI server." body="Check your connection before adding this address to a new app."
                action={<Button onClick={() => void discovery.refetch()}>Try again</Button>} />
            )}
          <SignIn available={verified} />
          {supported && <Group title="Paired apps" testId="s27-paired">
            {stale ? <StaleBanner onRetry={refresh} testId="s27-stale"><Tag id="stale" /> Paired apps did not refresh.</StaleBanner> : null}
            {!signer ? (
              <div className="os-card s27-card" data-testid="s27-clients-locked">
                <Link to="/connect" className="ob-link os-t-label" data-testid="s27-connect">Connect a wallet first</Link>
              </div>
            ) : !client ? (
              session.state === "unsupported" || session.state === "disconnected"
                ? <Notice title="Reconnect to manage access" body="Choose a wallet that can sign messages."
                    action={<Link to="/connect" className="ob-link os-t-label">Choose wallet</Link>} />
                : <Notice title="See your connected apps" testId="s27-session"
                    body="Sign a message to view or remove access for this wallet. Signing in costs nothing."
                    action={<Button onClick={session.requestSignIn} disabled={session.state !== "idle"} testId="s27-sign-in">Sign in</Button>} />
            ) : loading ? (
              <RosterSkeleton rows={1} testId="s27-clients-loading" />
            ) : query.isError && query.data === undefined ? (
              <Notice tone="stop" testId="s27-clients-error" title="Could not read paired apps." action={<Button onClick={refresh}>Try again</Button>} />
            ) : apps.length === 0 ? (
              <Notice
                testId="s27-clients-empty"
                title="No AI apps yet"
                body="Connected apps will appear here after you approve access."
                action={verified ? <AddressCopy address={address} /> : undefined}
              />
            ) : (
              <>
              <p className="os-t-body s27-hint">Removing an app ends its access to all squadrons for this wallet.</p>
              <List label="Paired apps" testId="s27-clients">
                {apps.map((app) => (
                  <AppRow
                    key={app.clientId}
                    app={app}
                    now={now}
                    busy={busy.has(app.clientId)}
                    leaving={leaving.has(app.clientId)}
                    failed={failed.has(app.clientId)}
                    onRemove={() => void removeApp(app.clientId)}
                  />
                ))}
              </List>
              </>
            )}
          </Group>}
        </div>

        <div className="s27-side">
          <Group title="Tools">
            <Tools />
          </Group>
        </div>
      </div>
    </Page>
  );
}

/** The empty state's one action: the same copy as the address card, but not filled (the screen has one filled button). */
function AddressCopy({ address }: { address: string }) {
  const { copied, copy } = useCopy(address);
  return (
    <Button glyph={copied ? "check" : "copy"} onClick={copy} testId="s27-empty-copy">{copied ? "Copied" : "Copy"}</Button>
  );
}

