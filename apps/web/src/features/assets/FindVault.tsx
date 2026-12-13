import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, shortKey } from "@opensquadron/ui-web";
import { Dialog } from "../../app/index.ts";
import { changeVaults, trackedVaults, vaultIndex, watchVaults } from "../../data/live/vaults.ts";
import type { VaultScope } from "../../data/live/vaults.ts";
import type { VaultOption } from "./model.ts";

type Derive = (multisig: string, index: number) => string;
interface Props extends VaultScope {
  vaults: readonly VaultOption[];
  verified: boolean;
  selected: string | null;
  autoOpen: boolean;
  close: (select?: string) => void;
}

export function FindVault({ network, multisig, vaults, verified, selected, autoOpen, close }: Props) {
  const scope = useMemo(() => ({ network, multisig }), [network, multisig]);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [stored, setStored] = useState(() => trackedVaults(scope));
  const [derive, setDerive] = useState<Derive>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [reset, setReset] = useState(false);
  const mounted = useRef(false);
  const requested = useRef(false);
  const currentClose = useRef(close);
  currentClose.current = close;

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => watchVaults(network, key => {
    if (!key || key === multisig) setStored(trackedVaults(scope));
  }), [network, multisig, scope]);
  useEffect(() => {
    if (!autoOpen) requested.current = false;
    if (autoOpen && verified && !requested.current) {
      requested.current = true;
      setOpen(true);
    }
  }, [autoOpen, verified]);
  useEffect(() => {
    if (!open || derive) return;
    let live = true;
    setFailed(false);
    void import("@opensquadron/txcheck").then(
      mod => { if (live) setDerive(() => mod.vaultPda); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [open, derive]);

  const index = vaultIndex(text);
  const known = vaults.find(vault => vault.index === index);
  const saved = index !== null && stored.indexes.includes(index);
  const address = useMemo(() => {
    if (!derive || index === null || !verified) return null;
    try {
      const expected = derive(multisig, index);
      return known && known.address !== expected ? null : expected;
    } catch { return null; }
  }, [derive, index, verified, multisig, known]);
  const invalid = text.length > 0 && index === null;
  const mismatch = verified && !!derive && index !== null && !address;
  const status = stored.status;

  function show() {
    setProblem("");
    setReset(false);
    setText(selected && vaultIndex(selected) !== null && !vaults.some(v => String(v.index) === selected) ? selected : "");
    setOpen(true);
  }
  function dismiss(select?: string) {
    setOpen(false);
    currentClose.current(select);
  }
  async function write(action: "include" | "forget" | "reset") {
    if (busy || !verified) return;
    if (action !== "reset" && (!address || index === null)) return;
    if (action === "include" && !known && status !== "ok") return;
    if (action === "include" && known) {
      dismiss(String(index));
      return;
    }
    setProblem("");
    setBusy(true);
    const written = await changeVaults(scope, action === "reset" ? { resetInvalid: true } :
      { index: index!, include: action === "include" });
    if (!mounted.current) return;
    setBusy(false);
    setStored(trackedVaults(scope));
    if (!written) {
      setProblem("Couldn’t save this change. Check browser storage and try again.");
      return;
    }
    if (action === "reset") {
      setReset(false);
      return;
    }
    // A lost or switched squadron can't navigate another session.
    dismiss(action === "include" ? String(index) : selected === String(index) ? "all" : undefined);
  }

  return <>
    <Button testId="find-vault" small disabled={!verified} onClick={show}>Find vault</Button>
    {verified && status !== "ok" && !open && <p className="s06-vault-notice os-t-body-small" role="status">
      {status === "invalid" ? "Your saved vault list couldn’t be read. Open Find vault to reset it." :
        "Browser storage is unavailable. Saved vaults may be missing."}
    </p>}
    <Dialog open={open} title="Find vault" onClose={() => { if (!busy) dismiss(); }}>
      <form className="s06-find" onSubmit={event => { event.preventDefault(); void write("include"); }}>
        <p className="os-t-body-small">
          {network === "devnet" ? "Devnet" : "Mainnet"} · {shortKey(multisig)}
        </p>
        <label className="s06-find-field os-t-label">
          Vault index
          <input type="text" autoComplete="off" inputMode="numeric" placeholder="0–255" data-testid="find-vault-index"
            value={text} aria-invalid={invalid} disabled={busy} aria-describedby="s06-vault-help"
            onChange={event => { setProblem(""); setText(event.target.value); }} />
        </label>
        <p id="s06-vault-help" className="os-t-body-small">
          {invalid ? "Enter a whole number from 0 to 255 without spaces or leading zeros." :
            "Vault 0 and vaults with spending limits appear automatically. Add other vaults by index on this device."}
        </p>
        {address ? <div className="s06-find-address" role="status">
          <span className="os-t-label">Vault {index} address</span>
          <bdi className="os-t-mono-small" data-testid="find-vault-address">{address}</bdi>
          <p className="os-t-body-small">{known ? "Already in your vault list." :
            "This address comes from the squadron and index. Open the vault to check its balance."}</p>
        </div> : null}
        {!verified && <p role="alert">Refresh the squadron before opening a vault.</p>}
        {mismatch && <p role="alert">The address doesn’t match the squadron. Close this window and refresh.</p>}
        {failed && <p role="alert">Couldn’t load the address check. Close this window and try again.</p>}
        {status === "unavailable" && <p role="alert">Browser storage is unavailable. Allow site storage to save vaults.</p>}
        {status === "invalid" && <div className="s06-find-address">
          <p role="alert">This browser’s saved vault list is unreadable. Resetting it clears the extra indices for this squadron on this device. Funds stay in the vaults.</p>
          <Button type="button" disabled={busy} onClick={() => reset ? void write("reset") : setReset(true)}>{reset ? "Confirm reset" : "Reset saved list"}</Button>
        </div>}
        {problem && <p role="alert">{problem}</p>}
        <Button wide tone="primary" type="submit" testId="find-vault-save"
          disabled={busy || !address || (!known && status !== "ok")}>
          {known ? "Open vault" : "Save and open vault"}
        </Button>
        {saved && !mismatch && <Button type="button" wide disabled={busy || !address} testId="find-vault-forget"
          onClick={() => void write("forget")}>Forget saved index on this device</Button>}
        <p className="os-t-caption">No signature or transaction is needed. Your funds stay where they are.</p>
      </form>
    </Dialog>
  </>;
}
