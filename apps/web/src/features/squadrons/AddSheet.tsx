/**
 * Add squadron: paste an address, scan a QR code, paste a link or find squadrons with the
 * connected key. Manual entries must pass an independent read before they can be saved.
 * Discovery already supplies verified list items.
 */
import { useEffect, useMemo, useState } from "react";
import { Button, Glyph, Sheet, ToneTag } from "@opensquadron/ui-web";
import type { SquadronListItem } from "@opensquadron/contracts";
import { Link, navigate, readFailure, useSettings } from "../../app/index.ts";
import { shortAddress } from "../../app/address.ts";
import { useSquadron } from "../../data/api/index.ts";
import { DiscoveryCoverage, useKeySquadrons } from "./DiscoveryCoverage.tsx";
import { UnavailableSquadrons } from "./UnavailableSquadrons.tsx";
import { useBehindRecheck } from "../../data/live/useBehindRecheck.ts";
import { Chevron, Field, Line, List } from "../connect/bridge/ui.tsx";
import { canScan, ScanView } from "../connect/bridge/scan.tsx";
import { parseSquadronInput, proposalPath } from "./book.ts";
import { initials } from "./Rows.tsx";
import { ReadIssue } from "./ReadIssue.tsx";
import { classifyDiscover, classifyPreview } from "./state.ts";

type Step = "menu" | "address" | "link" | "scan" | "discover";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function Preview({ multisig, name, listed, onAdd, proposal, onClose, save }: {
  proposal: string | undefined; onClose: () => void; multisig: string; name: string | undefined;
  listed: boolean; onAdd: () => void; save?: { label: string; detail: string };
}) {
  const snapshot = useSquadron({ multisig });
  const state = classifyPreview({ isPending: snapshot.isPending, isError: snapshot.isError, error: snapshot.error });
  useBehindRecheck(state.autoRecheck, () => snapshot.refetch());
  const failure = readFailure(snapshot);
  if (state.kind === "error" || failure.retrying || (snapshot.data && snapshot.data.multisig !== multisig)) {
    return <ReadIssue testId="s03-preview-error" error={failure.error} retrying={failure.retrying}
      retry={() => void snapshot.refetch()} fallback="Couldn’t verify this address. Check the network and try again." />;
  }
  if (state.kind === "loading" || snapshot.isFetching) {
    return (
      <div className="os-card ob-preview" role="region" aria-label="Multisig preview" aria-busy="true" data-testid="s03-preview-loading">
        <span className="ob-preview__name"><span className="ob-skel ob-skel--tile" /><span className="ob-skel ob-skel--w1" /></span>
        <Line live>{state.autoRecheck ? "Waiting for the second endpoint to catch up…" : "Checking the multisig…"}</Line>
        <span className="ob-skel os-btn" style={{ width: "100%" }} />
      </div>
    );
  }
  if (state.kind === "invalid" || !snapshot.data || snapshot.data.multisig !== multisig) {
    return (
      <Line tone="stop" testId="s03-invalid">
        That is not a Squads multisig.
      </Line>
    );
  }
  const s = snapshot.data;
  const voters = s.members.filter((member) => member.vote).length;
  return (
    <div className="os-card ob-preview" data-testid="s03-preview">
      <span className="ob-preview__name">
        <span className="ob-tile os-t-mono-small" aria-hidden="true">{initials(name, multisig)}</span>
        <span className={name === undefined ? "os-t-label os-faint" : "os-t-label"}>{name ?? "Multisig address"}</span>
        <ToneTag tone="muted">Squads v4</ToneTag>
      </span>
      <bdi dir="ltr" className="os-t-mono-small s03-address">{multisig}</bdi>
      <span className="ob-preview__facts os-t-caption">
        <span>{`${s.threshold} of ${voters} votes required`}</span>
        <span>{plural(s.members.length, "member", "members")}</span>
        <span>{plural(s.vaults.length, "vault", "vaults")}</span>
      </span>
      <Line tone="pass">Read from 2 endpoints</Line>
      {proposal ? <>
        <Line>Review on Mainnet without signing or saving this address.</Line>
        <Button tone="primary" wide testId="s03-open-proposal" onClick={() => {
          onClose();
          navigate(proposalPath(multisig, proposal));
        }}>Open proposal #{proposal}</Button>
      </> : <Line>{save?.detail ?? "Save on this device without signing."}</Line>}
      {listed ? (
        <ToneTag tone="muted" glyph={null} testId="s03-preview-listed">Already added</ToneTag>
      ) : (
        <Button tone={proposal ? "secondary" : "primary"} wide testId="s03-preview-add" onClick={onAdd}>{save?.label ?? "Add squadron"}</Button>
      )}
    </div>
  );
}

function Discover({ listedKeys, onAdd }: { listedKeys: readonly string[]; onAdd: (multisig: string) => void }) {
  const found = useKeySquadrons();
  const state = classifyDiscover({ isPending: found.isPending, isError: found.isError, error: found.error, count: found.data?.length ?? 0 });
  useBehindRecheck(state.autoRecheck, () => found.refetch());
  const failure = readFailure(found);
  if (failure.failed && !state.autoRecheck) {
    return <ReadIssue testId="s03-discover-error" error={failure.error} retrying={failure.retrying}
      retry={() => void found.refetch()} fallback="Squadrons did not load. You can still paste a multisig address." />;
  }
  if (state.kind === "loading") {
    return <>
      <span className="os-sr" role="status">Looking for squadrons for this key…</span>
      <ul className="os-card ob-list" aria-busy="true" aria-label="Squadrons for this key">
        {[0, 1].map((i) => (
          <li key={i} aria-hidden="true"><div className="ob-row ob-row--roster"><span className="ob-skel ob-skel--tile" /><span className="ob-skel ob-skel--w1" /></div></li>
        ))}
      </ul>
    </>;
  }
  const items = found.data ?? [];
  if (!found.search && state.kind === "empty" && !found.unavailable.length) return <Line testId="s03-discover-empty">No matches in this search.</Line>;
  return <>
    {items.length ? <List label="Find with my key" testId="s03-discover">
      {items.map((item: SquadronListItem) => {
        const added = listedKeys.includes(item.multisig);
        return (
          <li key={item.multisig} data-testid={`s03-discover-${item.multisig}`}>
            <div className="ob-row ob-row--roster">
              <span className="ob-tile os-t-mono-small" aria-hidden="true">{initials(item.name, item.multisig)}</span>
              <span className="ob-row__main">
                <span className={item.name === undefined ? "os-t-mono ob-row__name" : "os-t-label ob-row__name"}>{item.name ?? shortAddress(item.multisig)}</span>
                <span className="ob-row__facts os-t-caption">{item.name && <span className="os-t-mono-small">{shortAddress(item.multisig)}</span>}<span>{plural(item.threshold, "approval", "approvals")}</span></span>
              </span>
              {added ? <span className="os-t-caption ob-muted-end">Already added</span> : <Button small onClick={() => onAdd(item.multisig)} testId={`s03-discover-${item.multisig}-add`}>Add</Button>}
            </div>
          </li>
        );
      })}
    </List> : null}
    <UnavailableSquadrons query={found} testId="s03-discover-unavailable" />
    <DiscoveryCoverage query={found} testId="s03-discover-search" emptyId="s03-discover-empty" />
  </>;
}

export function AddSheet({ open, onClose, canDiscover, listedKeys, nameOf, onAdd }: {
  open: boolean;
  onClose: () => void;
  canDiscover: boolean;
  listedKeys: readonly string[];
  nameOf: (multisig: string) => string | undefined;
  onAdd: (multisig: string) => void;
}) {
  const { settings } = useSettings();
  const [step, setStep] = useState<Step>("menu");
  const [text, setText] = useState("");
  const back = () => {
    setText("");
    setStep("menu");
  };

  useEffect(() => {
    if (open) {
      setStep("menu");
      setText("");
    }
  }, [open]);

  const parsed = useMemo(() => (text.trim() === "" ? null : parseSquadronInput(text)), [text]);
  const otherNetwork = parsed?.ok && parsed.proposal && settings.network !== "mainnet-beta";
  const title = { menu: "Add squadron", address: "Paste address", link: "Paste link", scan: "Scan QR", discover: "Find with my key" }[step];
  const finish = (multisig: string) => {
    onAdd(multisig);
    onClose();
  };

  const options: { step: Step; testId: string }[] = [
    { step: "address", testId: "s03-add-paste" },
    ...(canScan() ? [{ step: "scan" as const, testId: "s03-add-scan" }] : []),
    { step: "link", testId: "s03-add-link" },
    ...(canDiscover ? [{ step: "discover" as const, testId: "s03-add-discover" }] : []),
  ];
  const label = (s: Step) => ({ menu: "", address: "Paste address", link: "Paste link", scan: "Scan QR", discover: "Find with my key" })[s];

  return (
    <>
      <Sheet open={open && step !== "scan"} onClose={onClose} label="Add squadron" title={title} testId="s03-add-sheet">
        <div className="ob-sheet">
          {step === "menu" ? (
            <>
              <p className="ob-lede os-t-body-small">Use the Squads v4 multisig address or link. Each vault has a separate address.</p>
              <List label="Add squadron">
                {options.map((o) => (
                  <li key={o.step}>
                    <button type="button" className="ob-row ob-row--wallet" data-testid={o.testId} onClick={() => setStep(o.step)}>
                      <span className="ob-choice-icon"><Glyph name={o.step === "address" ? "paste" : o.step === "link" ? "share" : o.step === "scan" ? "scan" : "wallet"} /></span>
                      <span className="ob-row__main">
                        <span className="os-t-label">{label(o.step)}</span>
                      </span>
                      <Chevron />
                    </button>
                  </li>
                ))}
                {!canDiscover && (
                  <li>
                    <Link className="ob-row ob-row--wallet" to="/connect" data-testid="s03-add-discover">
                      <span className="ob-choice-icon"><Glyph name="wallet" /></span>
                      <span className="ob-row__main">
                        <span className="os-t-label">Find with a wallet</span>
                        <span className="os-t-caption os-muted">Connect or watch a public address</span>
                      </span>
                      <Chevron />
                    </Link>
                  </li>
                )}
              </List>
              <Link to="/create" className="os-t-label ob-textbtn" data-testid="s03-create">
                Create a new squadron
              </Link>
            </>
          ) : null}

          {step === "address" || step === "link" ? (
            <>
              <Field
                label={step === "address" ? "Address" : "Squadron link"}
                error={otherNetwork ? "Switch to Mainnet in Settings to open this proposal." :
                  parsed && !parsed.ok ? "Enter a Solana address or an OpenSquadron link." : undefined}
                errorTestId="s03-invalid"
                inputProps={{ value: text, onChange: (e) => setText(e.target.value), autoFocus: true, placeholder: step === "address" ? "7xKX…gAsU" : "https://", inputMode: step === "address" ? "text" : "url" }}
                testId="s03-input"
              />
              {parsed?.ok && !otherNetwork ? (
                <Preview key={parsed.multisig} multisig={parsed.multisig} proposal={parsed.proposal} onClose={onClose}
                  name={nameOf(parsed.multisig)} listed={listedKeys.includes(parsed.multisig)} onAdd={() => finish(parsed.multisig)} />
              ) : null}
            </>
          ) : null}

          {step === "discover" && canDiscover ? <>
            <Discover listedKeys={listedKeys} onAdd={finish} />
            <Button onClick={() => setStep("address")} testId="s03-discover-paste">Paste address</Button>
          </> : null}
          {step !== "menu" ? <Button small tone="quiet" onClick={back} testId="s03-back"><Glyph name="back" /> Other ways to add</Button> : null}
        </div>
      </Sheet>
      {open && step === "scan" ? (
        <ScanView
          hint="Scan QR"
          closeLabel="Close"
          onClose={() => setStep("menu")}
          onRead={(value) => {
            setText(value);
            const scan = parseSquadronInput(value);
            setStep(scan.ok && scan.proposal ? "link" : "address");
          }}
        />
      ) : null}
    </>
  );
}
