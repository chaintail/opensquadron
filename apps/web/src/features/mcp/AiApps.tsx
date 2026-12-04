/** S27 AI apps: the server address, how to sign in, the apps paired with you, and what they may call. */
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Tag, ToneTag, age, clock } from "@opensquadron/ui-web";
import type { PairedClient } from "@opensquadron/contracts";
import { Link, useIdentity, useSettings } from "../../app/index.ts";
import { Group, Head, Line, List, Notice, Page, RosterSkeleton, StaleBanner } from "../connect/bridge/ui.tsx";
import { PAIRED_KEY, useMcpClient, usePairedClients } from "./usePaired.ts";
import { addressParts, cssMs, endpointOf, pairedAt, SCOPE_WORDS, splitClients } from "./model.ts";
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

function CodeBox({ code }: { code: string }) {
  const { copied, copy } = useCopy(code);
  return (
    <div className="s27-codebox" data-testid="s27-code-box">
      <span className="os-t-mono s27-code" data-testid="s27-code">{code}</span>
      <Button small glyph={copied ? "check" : "copy"} onClick={copy} aria-label={copied ? "Copied" : "Copy"} testId="s27-code-copy">{copied ? "Copied" : "Copy"}</Button>
      <ToneTag tone="review" testId="s27-code-once">Shown once</ToneTag>
    </div>
  );
}

function SignIn({ codes, shownCode, loading, signer, busy, failed, onCreate, onRevoke }: {
  codes: PairedClient[];
  shownCode: string | null;
  loading: boolean;
  signer: boolean;
  busy: boolean;
  failed: boolean;
  onCreate: () => void;
  onRevoke: (c: PairedClient) => void;
}) {
  const [mode, setMode] = useState("wallet");
  const now = useNow(30_000);
  return (
    <div className="os-card s27-card" data-testid="s27-signin">
      <span className="os-t-placard">Sign in</span>
      <Segmented
        label="Sign in"
        testId="s27-mode"
        value={mode}
        onChange={setMode}
        segments={[
          { value: "wallet", label: "Sign in with wallet" },
          { value: "code", label: "Access code" },
        ]}
      />
      {mode === "wallet" ? (
        <ol className="s27-steps" data-testid="s27-steps">
          {["Add the address in ChatGPT", "Sign in with your wallet", "Pick Read or Read and write"].map((text, i) => (
            <li key={text} className="os-t-body s27-step">
              <span className="os-t-mono-small s27-step__no">{i + 1}</span>{" "}
              <span>{text}</span>
            </li>
          ))}
        </ol>
      ) : (
        <div className="s27-code-panel" data-testid="s27-code-panel">
          {shownCode !== null ? <CodeBox code={shownCode} /> : null}
          {loading ? (
            <div className="s27-skel-row" aria-busy="true" data-testid="s27-code-loading"><span className="ob-skel ob-skel--w1" /></div>
          ) : codes.length > 0 ? (
            codes.map((c) => (
              <div key={c.clientId} className="s27-code-row" data-testid="s27-code-made">
                <span className="os-t-mono-small s27-code-row__text">Code made {clock(c.pairedAt, now)}</span>
                <Button small tone="secondary" className="os-btn--stop-outline" onClick={() => onRevoke(c)} disabled={busy} testId="s27-code-revoke">Revoke</Button>
              </div>
            ))
          ) : (
            <Button small disabled={!signer || busy} onClick={onCreate} testId="s27-code-create">Create code</Button>
          )}
          {failed ? <Line tone="stop" testId="s27-code-failed" live>Could not make a code.</Line> : null}
        </div>
      )}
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
              <span className="os-t-label">{app.name}</span>
              <span className="s27-tags">
                {app.scopes.map((s) => (
                  <ToneTag key={s} tone={s === "write" ? "review" : "ink"} glyph={null}>{SCOPE_WORDS[s]}</ToneTag>
                ))}
              </span>
            </div>
            <div className="s27-app__facts os-t-mono-small">
              <span>Paired {pairedAt(app.pairedAt)}</span>
              {app.lastCallAt === null ? null : <span>Last call {age(now - app.lastCallAt)}</span>}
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
  const { identity } = useIdentity();
  const signer = identity.mode === "wallet";
  const client = useMcpClient(settings.serverUrl);
  const address = endpointOf(settings.serverUrl);
  const query = usePairedClients(client, signer && address !== "");
  const cache = useQueryClient();
  const now = useNow(30_000);

  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Set<string>>(new Set());
  const [shownCode, setShownCode] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [codeFailed, setCodeFailed] = useState(false);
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
  const drop = useCallback((id: string) => cache.setQueryData<PairedClient[]>(PAIRED_KEY, (old) => (old ?? []).filter((c) => c.clientId !== id)), [cache]);

  const removeApp = async (id: string) => {
    setBusy((s) => toggle(s, id, true));
    setFailed((s) => toggle(s, id, false));
    try {
      await client.remove(id);
      setLeaving((s) => toggle(s, id, true));
      // The content fades over `motion.fastMs`, then the row collapses over `motion.normalMs`.
      await sleep(rootMs("--motion-fast", 120) + rootMs("--motion-normal", 250));
      drop(id);
    } catch {
      setFailed((s) => toggle(s, id, true));
    } finally {
      setLeaving((s) => toggle(s, id, false));
      if (alive.current) setBusy((s) => toggle(s, id, false));
    }
  };

  const createCode = async () => {
    setMaking(true);
    setCodeFailed(false);
    try {
      const made = await client.createCode();
      setShownCode(made.code);
      cache.setQueryData<PairedClient[]>(PAIRED_KEY, (old) => [made.client, ...(old ?? [])]);
    } catch {
      setCodeFailed(true);
    } finally {
      if (alive.current) setMaking(false);
    }
  };

  const revokeCode = async (c: PairedClient) => {
    setMaking(true);
    setCodeFailed(false);
    try {
      await client.remove(c.clientId);
      setShownCode(null);
      drop(c.clientId);
    } catch {
      setCodeFailed(true);
    } finally {
      if (alive.current) setMaking(false);
    }
  };

  if (address === "") {
    return (
      <Page testId="s27">
        <Head title="AI apps" />
        <Notice tone="stop" testId="s27-no-server" title="Could not read paired apps." action={<Link to="/settings" className="ob-link os-t-label">Settings</Link>} />
      </Page>
    );
  }

  const list = query.data ?? [];
  const { apps, codes } = splitClients(list);
  const loading = signer && query.isPending;
  const stale = query.isError && query.data !== undefined;
  const refresh = () => void query.refetch();

  return (
    <Page testId="s27">
      <Head title="AI apps" />
      <div className="s27-cols">
        <div className="s27-main">
          <AddressCard address={address} />
          <SignIn
            codes={codes}
            shownCode={shownCode}
            loading={loading}
            signer={signer}
            busy={making}
            failed={codeFailed}
            onCreate={() => void createCode()}
            onRevoke={(c) => void revokeCode(c)}
          />

          <Group title="Paired apps" testId="s27-paired">
            {stale ? <StaleBanner onRetry={refresh} testId="s27-stale"><Tag id="stale" /> Paired apps did not refresh.</StaleBanner> : null}
            {!signer ? (
              <div className="os-card s27-card" data-testid="s27-clients-locked">
                <Link to="/connect" className="ob-link os-t-label" data-testid="s27-connect">Connect a wallet first</Link>
              </div>
            ) : loading ? (
              <RosterSkeleton rows={1} testId="s27-clients-loading" />
            ) : query.isError && query.data === undefined ? (
              <Notice tone="stop" testId="s27-clients-error" title="Could not read paired apps." action={<Button onClick={refresh}>Try again</Button>} />
            ) : apps.length === 0 ? (
              <Notice
                testId="s27-clients-empty"
                title="No AI apps yet"
                body="Add the address in ChatGPT."
                action={<AddressCopy address={address} />}
              />
            ) : (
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
            )}
          </Group>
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

