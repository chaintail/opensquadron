import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@opensquadron/ui-web";
import { Link, useSettings } from "../../app/index.ts";
import { isAddress, shortAddress } from "../../app/address.ts";
import { useSquadrons } from "../../data/api/index.ts";
import { memberUnavailable, useMemberSession } from "../connect/MemberSessionProvider.tsx";
import type { MemberFetch } from "../connect/memberSession.ts";
import { Field, Line } from "../connect/bridge/ui.tsx";
import { useBook } from "../squadrons/useBook.ts";
import { AlertSheet, selectedNames } from "./AlertSheet.tsx";
import { AlertError, availability, serverClient, TELEGRAM_EVENTS } from "./serverClient.ts";
import type { Availability, EventType, Subscription, TelegramClient } from "./serverClient.ts";
import type { Prefs } from "./store.ts";
import "./telegram.css";

type Defaults = { defaults: Prefs["events"] };
type Owner = { wallet: string; expiresAt: number; server: string; fetcher: MemberFetch };
type Status = { subscription: Subscription; client: TelegramClient };
const caution = (error: unknown) => error instanceof AlertError ? error.message : "Couldn’t check Telegram. Try again.";

/** Let a superseded effect abort before sending its first GET, including development effect replay. */
function readAfterMount<T>(signal: AbortSignal, load: () => Promise<T>, save: (value: T) => void, problem: (value: string) => void) {
  queueMicrotask(() => {
    if (signal.aborted) return;
    void load().then(value => {
      if (!signal.aborted) save(value);
    }, error => { if (!signal.aborted) problem(caution(error)); });
  });
}

function SettingsLink() {
  return <Link to="/settings?help=server" className="os-btn os-btn--line">Server setup</Link>;
}

/** Anonymous capability discovery precedes any sign-in prompt. No preview or ambient session fallback. */
export function PrivateTelegram({ defaults }: Defaults) {
  const { settings } = useSettings();
  const member = useMemberSession();
  const server = settings.serverUrl;
  const [capability, setCapability] = useState<Availability>();
  const [retry, setRetry] = useState(0);
  const [issue, setIssue] = useState("");
  const canAsk = !["off", "disconnected", "unsupported"].includes(member.state);
  useEffect(() => {
    if (!canAsk) return;
    const controller = new AbortController();
    setIssue("");
    setCapability(undefined);
    readAfterMount(controller.signal, () => availability(server, controller.signal), setCapability, setIssue);
    return () => controller.abort();
  }, [server, retry, canAsk]);

  const manage = capability?.available || capability?.management;
  return <div className="os-card ob-channel tg-card" data-testid="s26-telegram">
    <div className="tg-heading">
      <span className="os-t-label">Telegram</span>
      {capability?.available && <span className="os-t-caption">@{capability.username}</span>}
    </div>
    {member.state === "off" ? <>
      <Line testId="s26-off">{memberUnavailable(member.reason)}</Line>
      <SettingsLink />
    </> : member.state === "unsupported" || member.state === "disconnected" ? <>
      <Line>Connect a wallet that can sign messages to manage private alerts.</Line>
      <Link to="/connect" className="os-btn os-btn--line">Choose a wallet</Link>
    </> : issue ? <>
      <Line tone="stop" live>{issue}</Line>
      <Button onClick={() => setRetry(n => n + 1)}>Try again</Button>
    </> : !capability ? <Line live>Checking Telegram availability…</Line> : !manage ? <>
      <Line testId="s26-off">Telegram alerts are off on this server. Your local preferences are still available.</Line>
      <SettingsLink />
    </> : member.fetcher && member.wallet && member.expiresAt ? <>
      {!capability.available && <Line tone="review">New alerts are off. You can still remove a saved connection.</Line>}
      <SquadronChoice defaults={defaults} server={server} wallet={member.wallet} fetcher={member.fetcher} expiresAt={member.expiresAt} />
      <div className="tg-session">
        <span className="os-t-caption">Signed in as {shortAddress(member.wallet)}</span>
        <Button tone="quiet" onClick={member.signOut}>Sign out</Button>
      </div>
    </> : <>
      <Line>{capability.available
        ? "Get a private alert when a proposal changes. Sign in, choose a squadron and verify your chat before turning alerts on."
        : "New alerts are off. Sign in if you need to remove an existing connection."}</Line>
      <Button wide tone="primary" onClick={member.requestSignIn} disabled={member.state !== "idle"} testId="telegram-sign-in">
        {capability.available ? "Sign in to manage alerts" : "Sign in to remove alerts"}
      </Button>
    </>}
  </div>;
}

function SquadronChoice(props: Owner & Defaults) {
  const listing = useSquadrons();
  const choiceId = useId();
  const { book } = useBook();
  const [choice, setChoice] = useState("");
  const [manual, setManual] = useState("");
  const [selected, setSelected] = useState("");
  const [invalid, setInvalid] = useState(false);
  const names = new Map((listing.data ?? []).map(item => [item.multisig, item.name]));
  const options = [...new Set([...names.keys(), ...book.added, ...book.archived, choice])].filter(isAddress);
  return <div className="tg-stack">
    <div className="tg-select os-t-label">
      <label htmlFor={choiceId}>Squadron</label>
      <select id={choiceId} value={choice} onChange={event => {
        const next = event.currentTarget.value;
        setChoice(next);
        setManual("");
        setInvalid(false);
        setSelected(isAddress(next) ? next : "");
      }}>
        <option value="">Choose a squadron</option>
        {options.map(address => {
          const name = book.names[address] ?? names.get(address);
          return <option key={address} value={address}>
            {name ? name.slice(0, 40) + " · " : ""}{shortAddress(address)}
          </option>;
        })}
        <option value="manual">Enter a squadron address</option>
      </select>
    </div>
    {listing.isError && <Line tone="review">Couldn’t load every squadron. Enter an address to continue.</Line>}
    {!listing.isError && !options.length && !listing.isLoading &&
      <Line>Enter an address to manage a squadron you’ve left or one missing from your list.</Line>}
    {choice === "manual" && <form className="tg-stack" onSubmit={event => {
      event.preventDefault();
      const value = manual.trim();
      if (isAddress(value)) setSelected(value);
      else setInvalid(true);
    }}>
      <Field label="Squadron address" error={invalid ? "Enter a 32-byte Solana address." : undefined}
        inputProps={{ value: manual, maxLength: 64, onChange: event => {
          setManual(event.currentTarget.value);
          setInvalid(false);
          setSelected("");
        } }} />
      {!selected && <Button wide tone="line" type="submit">Check this address</Button>}
    </form>}
    {selected && <>
      <code className="tg-address os-t-mono">{selected}</code>
      <SubscriptionPanel key={selected} {...props} multisig={selected} />
    </>}
  </div>;
}

function SubscriptionPanel({ wallet, multisig, expiresAt, server, fetcher, defaults }: Owner & Defaults & { multisig: string }) {
  const [ready, setReady] = useState<Status>();
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState(0);
  const [sheet, setSheet] = useState<"pair" | "revoke">();
  const current = useRef<TelegramClient | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    const client = serverClient(server, fetcher, { wallet, multisig, expiresAt, signal: controller.signal });
    current.current = client;
    setIssue("");
    setSheet(undefined);
    setReady(undefined);
    readAfterMount(controller.signal, client.status, subscription => setReady({ subscription, client }), setIssue);
    return () => { current.current = undefined; controller.abort(); };
  }, [server, wallet, multisig, expiresAt, fetcher, retry]);

  const reload = () => {
    setSheet(undefined);
    setNotice("");
    setRetry(value => value + 1);
  };
  if (issue) return <>
    <Line tone="stop" live>{issue}</Line>
    <Button onClick={reload}>Check again</Button>
  </>;
  if (!ready) return <Line live>Checking your alert settings…</Line>;
  const { client, subscription } = ready;
  const { linked, registered, events, capability } = subscription;
  const initial: readonly EventType[] = linked ? events : TELEGRAM_EVENTS.filter(event => defaults[event.id]).map(event => event.type);
  return <>
    {notice && <Line live tone="pass">{notice}</Line>}
    <div className="tg-summary" data-testid="telegram-status">
      <span className="os-t-label">{linked ? "Alerts on" : registered ? "Saved connection" : "Alerts off"}</span>
      {linked ? <Line>{selectedNames(events)}</Line> : registered
        ? <Line>This connection is inactive. Remove it or verify a private chat again.</Line>
        : <Line>{capability.available ? "Choose proposal events and verify your private chat." : "No saved connection for this squadron."}</Line>}
    </div>
    {capability.available && <Button wide tone="primary" onClick={() => setSheet("pair")}>
      {linked ? "Change alerts" : "Set up Telegram"}
    </Button>}
    {registered && <Button wide tone="line" onClick={() => setSheet("revoke")}>
      {linked ? "Turn off alerts" : "Remove connection"}
    </Button>}
    {sheet && <AlertSheet kind={sheet} client={client} wallet={wallet} multisig={multisig}
      subscription={subscription} initial={initial} onClose={() => setSheet(undefined)}
      onRefresh={reload} onSaved={updated => {
        if (client !== current.current) return;
        setSheet(undefined);
        setReady({ client, subscription: updated });
        setNotice(updated.linked ? "Private chat verified. Alerts are on for this squadron." : "Telegram alerts removed for this squadron.");
      }} />}
  </>;
}
