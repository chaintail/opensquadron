import { useEffect, useRef, useState } from "react";
import { Button, Sheet } from "@opensquadron/ui-web";
import { Field, Line, List, ToggleRow } from "../connect/bridge/ui.tsx";
import { AlertError, TELEGRAM_EVENTS } from "./serverClient.ts";
import type { Challenge, EventType, Subscription, TelegramClient } from "./serverClient.ts";

export function selectedNames(events: readonly EventType[]) {
  return TELEGRAM_EVENTS.filter(event => events.includes(event.type)).map(event => event.label).join(" · ");
}

type Step = "events" | "code" | "review" | "revoke" | "refresh";
type Props = {
  kind: "pair" | "revoke";
  client: TelegramClient;
  wallet: string;
  multisig: string;
  subscription: Subscription;
  initial: readonly EventType[];
  onClose(): void;
  onRefresh(): void;
  onSaved(status: Subscription): void;
};

const titles: Record<Step, string> = {
  events: "Choose proposal alerts", code: "Verify your private chat", review: "Review Telegram alerts",
  revoke: "Remove Telegram alerts?", refresh: "Check alert settings",
};

export function AlertSheet({ kind, client, wallet, multisig, subscription, initial, onClose, onSaved, onRefresh }: Props) {
  const [step, setStep] = useState<Step>(kind === "pair" ? "events" : "revoke");
  const [events, setEvents] = useState(initial);
  const [challenge, setChallenge] = useState<Challenge>();
  const [code, setCode] = useState("");
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  const pending = useRef<Challenge | null>(null);
  const { capability, registered } = subscription;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const request = pending.current;
      pending.current = null;
      if (request) void client.cancel(request).catch(() => undefined);
    };
  }, [client]);

  useEffect(() => {
    if (!challenge || step === "refresh") return;
    const timer = window.setTimeout(() => {
      if (step === "review" && busy.current) return;
      setCode("");
      setConsent(false);
      setError("This link expired. Check your settings, then start a new link.");
      setStep("refresh");
    }, Math.max(0, challenge.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [challenge, step]);

  const run = async (action: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setWorking(true);
    setError("");
    try {
      await action();
    } catch (problem) {
      if (!mounted.current) return;
      const reason = problem instanceof AlertError ? problem.reason : "offline";
      const message = problem instanceof AlertError ? problem.message : "Couldn’t reach the server.";
      if (step === "review" || step === "revoke" || reason === "invalid" ||
        reason === "expired" || reason === "unavailable" || (step === "code" && reason !== "code")) {
        setStep("refresh");
        setConsent(false);
        setCode("");
        setError(reason === "offline" && (step === "review" || step === "revoke")
          ? "The server may have received your change. Check the current settings before trying again."
          : message);
      } else {
        setError(message);
        setCode("");
      }
    } finally {
      busy.current = false;
      if (mounted.current) setWorking(false);
    }
  };

  const begin = () => run(async () => {
    const next = await client.begin(capability, events);
    if (!mounted.current) {
      void client.cancel(next).catch(() => undefined);
      return;
    }
    pending.current = next;
    setChallenge(next);
    setStep("code");
  });
  const verify = () => run(async () => {
    if (!challenge) return;
    await client.verify(challenge, code);
    if (!mounted.current) return;
    setCode("");
    setStep("review");
  });
  const confirm = () => run(async () => {
    if (!challenge || !consent) return;
    const result = await client.confirm(challenge, consent);
    if (mounted.current) { pending.current = null; onSaved(result); }
  });
  const revoke = () => run(async () => {
    await client.revoke();
    if (mounted.current) onSaved({ registered: false, linked: false, events: [], capability });
  });
  const close = () => {
    if (busy.current && (step === "review" || step === "revoke")) return;
    if (step === "refresh") onRefresh();
    else onClose();
  };

  return <Sheet open onClose={close} title={titles[step]} label={titles[step]} testId="telegram-setup">
    <div className="tg-stack">
      {step === "events" && capability.available && <>
        <Line>Choose updates for this squadron. Your local defaults stay the same.</Line>
        <code className="tg-address os-t-mono">{multisig}</code>
        <List label="Telegram events">
          {TELEGRAM_EVENTS.map(event => <ToggleRow key={event.type} label={event.label} disabled={working}
            on={events.includes(event.type)} onChange={enabled => {
              const selected = new Set(events);
              if (enabled) selected.add(event.type);
              else selected.delete(event.type);
              setEvents(TELEGRAM_EVENTS.map(item => item.type).filter(type => selected.has(type)));
            }} />)}
        </List>
        <Line>{events.length ? "Next, you’ll get a one-time link to @" + capability.username + "." : "Choose at least one event."}</Line>
        {error && <p role="alert">{error}</p>}
        <Button wide tone="primary" loading={working} disabled={!events.length || working} onClick={() => void begin()}>
          Get a private link
        </Button>
      </>}
      {step === "code" && challenge && capability.available && <>
        <Line>Open @{capability.username} in Telegram and press Start. Use the eight digits from your own private chat. Never share this code or link.</Line>
        <a className="os-btn os-btn--line os-btn--wide" href={challenge.botUrl} target="_blank" referrerPolicy="no-referrer"
          rel="noopener noreferrer" data-testid="telegram-open">Open Telegram</a>
        <form className="tg-stack" onSubmit={event => { event.preventDefault(); if (code.length === 8) void verify(); }}>
          <Field label="Eight-digit code" inputProps={{ type: "text", inputMode: "numeric", value: code, maxLength: 8,
            autoComplete: "off", disabled: working, onChange: event => {
              setError("");
              setCode(event.currentTarget.value.replace(/\D/g, "").slice(0, 8));
            } }} />
          <Line>The link expires within five minutes. Verification alone won’t start alerts.</Line>
          {error && <p role="alert">{error}</p>}
          <Button wide type="submit" tone="primary" loading={working} disabled={code.length !== 8 || working}>Verify code</Button>
        </form>
      </>}
      {(step === "review" || step === "revoke") && <>
        {step === "review" && capability.available && <Line tone="pass" live>Private chat verified with @{capability.username}.</Line>}
        <dl className="tg-facts">
          <div><dt>Squadron</dt><dd className="os-t-mono">{multisig}</dd></div>
          <div><dt>Wallet</dt><dd className="os-t-mono">{wallet}</dd></div>
          {step === "review" && <div><dt>Events</dt><dd>{selectedNames(events)}</dd></div>}
        </dl>
      </>}
      {step === "review" && <>
        <Line>Telegram receives your chat ID and a link to the squadron or proposal. Alerts use generic wording. Send /stop in the bot chat to stop all its alerts.</Line>
        {registered && <Line tone="review">This replaces your existing connection for this squadron.</Line>}
        <label className="tg-consent">
          <input type="checkbox" checked={consent} disabled={working} onChange={e => setConsent(e.currentTarget.checked)} />
          I want these alerts in the chat that sent my code.
        </label>
        <Button wide tone="primary" disabled={!consent || working} loading={working} onClick={() => void confirm()}>
          {registered ? "Replace alerts" : "Turn on alerts"}
        </Button>
      </>}
      {step === "revoke" && <>
        <Line>This removes your Telegram connection for this squadron. Your other squadrons are unchanged.</Line>
        <Button wide tone="primary" disabled={working} loading={working} onClick={() => void revoke()}>Remove Telegram alerts</Button>
      </>}
      {step === "refresh" ? <>
        <p role="alert">{error}</p>
        <Button wide onClick={close}>Check current settings</Button>
      </> : <Button wide tone="quiet" disabled={working && (step === "review" || step === "revoke")} onClick={close}>Cancel</Button>}
    </div>
  </Sheet>;
}
