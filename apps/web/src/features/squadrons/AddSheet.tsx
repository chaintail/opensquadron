/**
 * Add squadron: paste an address, scan a QR code, paste a link or find squadrons with the
 * connected key. Every route ends in the same preview card, read through `useSquadron`; a
 * squadron that cannot be read is never added.
 */
import { useEffect, useMemo, useState } from "react";
import { Button, Sheet, ToneTag } from "@opensquadron/ui-web";
import type { SquadronListItem } from "@opensquadron/contracts";
import { Link } from "../../app/index.ts";
import { shortAddress } from "../../app/address.ts";
import { useSquadron, useSquadrons } from "../../data/api/index.ts";
import { useBehindRecheck } from "../../data/live/index.ts";
import { Chevron, Field, Line, List } from "../connect/bridge/ui.tsx";
import { canScan, ScanView } from "../connect/bridge/scan.tsx";
import { parseSquadronInput } from "./book.ts";
import { initials } from "./Rows.tsx";
import { classifyDiscover, classifyPreview } from "./state.ts";

type Step = "menu" | "address" | "link" | "scan" | "discover";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Preview({ multisig, name, listed, onAdd }: { multisig: string; name: string | undefined; listed: boolean; onAdd: () => void }) {
  const snapshot = useSquadron({ multisig });
  const state = classifyPreview({ isPending: snapshot.isPending, isError: snapshot.isError, error: snapshot.error });
  useBehindRecheck(state.autoRecheck, () => snapshot.refetch());
  if (state.kind === "loading") {
    return (
      <div className="os-card ob-preview" aria-busy="true" data-testid="s03-preview-loading">
        <span className="ob-preview__name"><span className="ob-skel ob-skel--tile" /><span className="ob-skel ob-skel--w1" /></span>
        <span className="ob-skel ob-skel--w2" />
        <span className="ob-skel os-btn" style={{ width: "100%" }} />
      </div>
    );
  }
  if (state.kind === "invalid" || !snapshot.data) {
    return (
      <Line tone="stop" testId="s03-invalid">
        That is not a Squads multisig.
      </Line>
    );
  }
  const s = snapshot.data;
  return (
    <div className="os-card ob-preview" data-testid="s03-preview">
      <span className="ob-preview__name">
        <span className="ob-tile os-t-mono-small" aria-hidden="true">{initials(name, multisig)}</span>
        <span className={name === undefined ? "os-t-label os-faint" : "os-t-label"}>{name ?? "Unnamed"}</span>
        <span className="os-t-mono os-faint" style={{ marginInlineStart: "auto" }}>{shortAddress(multisig)}</span>
      </span>
      <span className="ob-preview__facts os-t-caption">
        <span>{`${s.threshold} of ${s.members.length}`}</span>
        <span>{plural(s.members.length, "member", "members")}</span>
        <span>{plural(s.vaults.length, "vault", "vaults")}</span>
      </span>
      <Line tone="pass">Read from 2 endpoints</Line>
      {listed ? (
        <ToneTag tone="muted" glyph={null} testId="s03-preview-listed">Already added</ToneTag>
      ) : (
        <Button tone="primary" wide testId="s03-preview-add" onClick={onAdd}>Add</Button>
      )}
    </div>
  );
}

function Discover({ listedKeys, onAdd }: { listedKeys: readonly string[]; onAdd: (multisig: string) => void }) {
  const found = useSquadrons();
  const state = classifyDiscover({ isPending: found.isPending, isError: found.isError, error: found.error, count: found.data?.length ?? 0 });
  useBehindRecheck(state.autoRecheck, () => found.refetch());
  if (state.kind === "loading") {
    return (
      <ul className="os-card ob-list" aria-busy="true" aria-label="Loading">
        {[0, 1].map((i) => (
          <li key={i}><div className="ob-row ob-row--roster"><span className="ob-skel ob-skel--tile" /><span className="ob-skel ob-skel--w1" /></div></li>
        ))}
      </ul>
    );
  }
  if (state.kind === "error") {
    return (
      <div className="ob-stack">
        <Line tone="stop">Squadrons did not load.</Line>
        <Button small onClick={() => void found.refetch()}>Try again</Button>
      </div>
    );
  }
  const items = found.data ?? [];
  if (state.kind === "empty") return <Line testId="s03-discover-empty">No squadrons for this key.</Line>;
  return (
    <List label="Find with my key" testId="s03-discover">
      {items.map((item: SquadronListItem) => {
        const added = listedKeys.includes(item.multisig);
        return (
          <li key={item.multisig} data-testid={`s03-discover-${item.multisig}`}>
            <div className="ob-row ob-row--roster">
              <span className="ob-tile os-t-mono-small" aria-hidden="true">{initials(item.name, item.multisig)}</span>
              <span className="ob-row__main">
                <span className={item.name === undefined ? "os-t-mono ob-row__name" : "os-t-label ob-row__name"}>{item.name ?? shortAddress(item.multisig)}</span>
                <span className="ob-row__facts os-t-caption"><span>{`${item.threshold} of ${item.memberCount}`}</span></span>
              </span>
              {added ? <span className="os-t-caption ob-muted-end">Already added</span> : <Button small onClick={() => onAdd(item.multisig)} testId={`s03-discover-${item.multisig}-add`}>Add</Button>}
            </div>
          </li>
        );
      })}
    </List>
  );
}

export function AddSheet({ open, onClose, canDiscover, listedKeys, nameOf, onAdd }: {
  open: boolean;
  onClose: () => void;
  canDiscover: boolean;
  listedKeys: readonly string[];
  nameOf: (multisig: string) => string | undefined;
  onAdd: (multisig: string) => void;
}) {
  const [step, setStep] = useState<Step>("menu");
  const [text, setText] = useState("");

  useEffect(() => {
    if (open) {
      setStep("menu");
      setText("");
    }
  }, [open]);

  const parsed = useMemo(() => (text.trim() === "" ? null : parseSquadronInput(text)), [text]);
  const title = { menu: "Add squadron", address: "Paste address", link: "Paste link", scan: "Scan QR", discover: "Find with my key" }[step];
  const finish = (multisig: string) => {
    onAdd(multisig);
    onClose();
  };

  const options: { step: Step; testId: string; disabled?: boolean; note?: string }[] = [
    { step: "address", testId: "s03-add-paste" },
    ...(canScan() ? [{ step: "scan" as const, testId: "s03-add-scan" }] : []),
    { step: "link", testId: "s03-add-link" },
    { step: "discover", testId: "s03-add-discover", disabled: !canDiscover, ...(canDiscover ? {} : { note: "Connect a wallet first" }) },
  ];
  const label = (s: Step) => ({ menu: "", address: "Paste address", link: "Paste link", scan: "Scan QR", discover: "Find with my key" })[s];

  return (
    <>
      <Sheet open={open && step !== "scan"} onClose={onClose} label="Add squadron" title={title} testId="s03-add-sheet">
        <div className="ob-sheet">
          {step === "menu" ? (
            <>
              <List label="Add squadron">
                {options.map((o) => (
                  <li key={o.step}>
                    <button type="button" className="ob-row ob-row--wallet" disabled={o.disabled} data-testid={o.testId} onClick={() => setStep(o.step)}>
                      <span className="ob-row__main">
                        <span className="os-t-label">{label(o.step)}</span>
                        {o.note ? <span className="os-t-caption os-muted">{o.note}</span> : null}
                      </span>
                      <Chevron />
                    </button>
                  </li>
                ))}
              </List>
              <Link to="/create" className="os-t-label ob-textbtn" data-testid="s03-create">
                Create a new squadron
              </Link>
            </>
          ) : null}

          {step === "address" || step === "link" ? (
            <>
              <Field
                label={step === "address" ? "Address" : "Paste link"}
                inputProps={{ value: text, onChange: (e) => setText(e.target.value), autoFocus: true, placeholder: step === "address" ? "7xKX…gAsU" : "https://", "aria-label": step === "address" ? "Address" : "Paste link" }}
                testId="s03-input"
              />
              {parsed === null ? null : parsed.ok ? (
                <Preview multisig={parsed.multisig} name={nameOf(parsed.multisig)} listed={listedKeys.includes(parsed.multisig)} onAdd={() => finish(parsed.multisig)} />
              ) : (
                <Line tone="stop" testId="s03-invalid">That is not a Squads multisig.</Line>
              )}
            </>
          ) : null}

          {step === "discover" ? <Discover listedKeys={listedKeys} onAdd={finish} /> : null}
        </div>
      </Sheet>
      {open && step === "scan" ? (
        <ScanView
          hint="Scan QR"
          closeLabel="Close"
          onClose={() => setStep("menu")}
          onRead={(value) => {
            setText(value);
            setStep("address");
          }}
        />
      ) : null}
    </>
  );
}
