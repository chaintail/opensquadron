/**
 * The identity button in the shell header and its dialog: connect a wallet-standard wallet,
 * switch wallet, disconnect, or watch an address.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import type { WalletName } from "@solana/wallet-adapter-base";
import { Dialog } from "./Dialog.tsx";
import { useIdentity } from "./identity.tsx";
import { shortAddress } from "./address.ts";

const buttonBase = "os-press os-target inline-flex items-center justify-center gap-2 rounded-md px-4 text-sm font-medium whitespace-nowrap";
const buttonQuiet = `${buttonBase} border border-line-strong text-text-primary hover:bg-surface-raised`;

function WalletIcon({ src }: { src: string }) {
  return <img src={src} alt="" width={24} height={24} className="h-5 w-5 shrink-0 rounded-sm outline outline-1 -outline-offset-1 outline-line-subtle" />;
}

function WalletList({ onConnected }: { onConnected: () => void }) {
  const { wallets, wallet, select, connect, disconnect, connecting, connected } = useWallet();
  const { problem, clearProblem } = useIdentity();
  const [pending, setPending] = useState<string | null>(null);

  const available = wallets.filter((w) => w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable);

  useEffect(() => {
    if (pending !== null && connected && wallet?.adapter.name === pending) {
      setPending(null);
      onConnected();
    }
  }, [pending, connected, wallet, onConnected]);

  useEffect(() => {
    if (problem !== null) setPending(null);
  }, [problem]);

  const choose = useCallback(
    async (name: WalletName) => {
      clearProblem();
      setPending(name);
      if (wallet?.adapter.name === name) {
        await connect().catch(() => undefined);
        return;
      }
      // Switching: end the old session first, so its disconnect event cannot undo the new choice.
      if (connected) await disconnect().catch(() => undefined);
      select(name);
    },
    [wallet, connected, select, connect, disconnect, clearProblem],
  );

  if (available.length === 0) {
    return (
      <div className="flex flex-col gap-1" data-testid="no-wallet">
        <p className="m-0 text-sm font-medium">No wallet found in this browser</p>
        <p className="m-0 text-sm text-text-secondary">Install a Solana wallet, then reload this page.</p>
      </div>
    );
  }

  return (
    <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Wallets">
      {available.map((w) => {
        const name = w.adapter.name;
        const isPending = pending === name && (connecting || problem === null);
        const failed = problem !== null && problem.walletName === name;
        return (
          <li key={name} className="flex flex-col gap-1">
            <button
              type="button"
              className="os-press os-target flex w-full items-center gap-3 rounded-md border border-line-subtle bg-surface-raised px-4 text-start text-md hover:border-line-strong disabled:opacity-60"
              disabled={pending !== null && !isPending}
              aria-busy={isPending}
              onClick={() => void choose(name)}
            >
              <WalletIcon src={w.adapter.icon} />
              <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
              {isPending ? <span className="text-sm whitespace-nowrap text-text-secondary">Connecting…</span> : null}
            </button>
            {failed ? (
              <p className="m-0 text-sm text-verdict-stop" role="alert">
                {name} did not connect. Try again.
              </p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function WatchForm({ onWatching }: { onWatching: () => void }) {
  const { watch } = useIdentity();
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const inputId = useId();
  const errorId = useId();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (watch(value)) onWatching();
    else setInvalid(true);
  };

  return (
    <form className="flex flex-col gap-2" onSubmit={submit} noValidate>
      <label htmlFor={inputId} className="text-sm font-medium text-text-secondary">
        Watch an address
      </label>
      <div className="flex gap-3">
        <input
          id={inputId}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setInvalid(false);
          }}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          inputMode="text"
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          className="os-target min-w-0 flex-1 rounded-md border border-line-strong bg-surface-inset px-3 font-mono text-text-primary aria-[invalid=true]:border-verdict-stop"
        />
        <button type="submit" className={buttonQuiet}>
          Watch
        </button>
      </div>
      {invalid ? (
        <p id={errorId} className="m-0 text-sm text-verdict-stop" role="alert">
          That is not a Solana address. Check it and try again.
        </p>
      ) : null}
    </form>
  );
}

function KeyRow({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = () => {
    void navigator.clipboard?.writeText(address).then(() => {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="flex items-center gap-3 rounded-md border border-line-subtle bg-surface-inset py-2 ps-3 pe-2">
      <code className="min-w-0 flex-1 font-mono text-sm break-all text-text-primary" data-testid="identity-key">
        {address}
      </code>
      <button type="button" onClick={copy} className={`${buttonBase} text-text-secondary hover:text-text-primary`} aria-live="polite">
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export function IdentityControl() {
  const { identity, stopWatching } = useIdentity();
  const { disconnect } = useWallet();
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const close = useCallback(() => {
    setOpen(false);
    setSwitching(false);
  }, []);

  const title = identity.mode === "wallet" ? "Connected" : identity.mode === "watch" ? "Watching" : "Connect";

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={identity.mode === "none" ? buttonQuiet : `${buttonBase} border border-line-subtle bg-surface-raised hover:border-line-strong`}
        data-testid="identity-button"
      >
        {identity.mode === "none" ? "Connect" : null}
        {identity.mode === "wallet" ? <WalletIcon src={identity.walletIcon} /> : null}
        {identity.mode === "watch" ? <span className="rounded-sm border border-line-strong px-1 text-xs font-medium text-text-secondary">Watch only</span> : null}
        {identity.mode !== "none" ? <span className="font-mono" title={identity.key}>{shortAddress(identity.key)}</span> : null}
      </button>

      <Dialog open={open} onClose={close} title={title}>
        {identity.mode === "none" ? (
          <>
            <WalletList onConnected={close} />
            <WatchForm onWatching={close} />
          </>
        ) : null}

        {identity.mode === "wallet" ? (
          <>
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2 text-sm text-text-secondary">
                <WalletIcon src={identity.walletIcon} />
                <span>{identity.walletName}</span>
              </div>
              <KeyRow address={identity.key} />
            </div>
            {switching ? (
              <WalletList onConnected={close} />
            ) : (
              <div className="flex flex-wrap gap-3">
                <button type="button" className={buttonQuiet} onClick={() => setSwitching(true)}>
                  Switch wallet
                </button>
                <button
                  type="button"
                  className={buttonQuiet}
                  onClick={() => {
                    void disconnect().catch(() => undefined);
                    close();
                  }}
                >
                  Disconnect
                </button>
              </div>
            )}
          </>
        ) : null}

        {identity.mode === "watch" ? (
          <>
            <KeyRow address={identity.key} />
            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                className={buttonQuiet}
                onClick={() => {
                  stopWatching();
                  close();
                }}
              >
                Stop watching
              </button>
            </div>
            <WalletList onConnected={close} />
          </>
        ) : null}
      </Dialog>
    </>
  );
}
