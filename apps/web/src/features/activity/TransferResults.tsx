import { useEffect, useRef, useState } from "react";
import { Button } from "@opensquadron/ui-web";
import { explorerUrl, useSettings } from "../../app/index.ts";
import { readTransfers, RECENT_LIMIT, transferIssues, type TransferRead, type TransferRecord, type TransferRequest } from "./readTransfers.ts";
import { validTransferSignature, type TransferTarget } from "./vaultTransfers.ts";

export function Time({ at }: { at: number }) {
  const date = new Date(at);
  return <time dateTime={date.toISOString()}>{date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })}</time>;
}

export function Account({ label, address }: { label: string; address: string }) {
  return <div className="s15-field">
    <span className="os-t-caption">{label}</span>
    <span className="s15-transfer-key os-t-mono-small" dir="ltr">{address}</span>
  </div>;
}

function RecordView({ record, target, recent }: { record: TransferRecord; target: TransferTarget; recent: boolean }) {
  const { settings } = useSettings();
  const info = "evidence" in record ? record.evidence : null;
  return (
    <article className="s15-transfer-record" data-testid="s15-transfer-record">
      {info?.kind === "instruction" ? (
        <>
          <h4 className="os-t-heading" data-testid="s15-transfer-direction">{info.direction} instruction</h4>
          <strong className="os-t-body" data-testid="s15-transfer-amount">
            {info.amount} {target.kind === "sol" ? "SOL" : "tokens"}
          </strong>
          <p className="os-t-caption">{info.raw} {target.kind === "sol" ? "lamports" : "base units"}</p>
          <Account label="From" address={info.source} />
          <Account label="To" address={info.destination} />
        </>
      ) : (
        <p data-testid="s15-transfer-explanation" className="os-t-body">
          {"issue" in record ? transferIssues[record.issue] : info?.reason}
        </p>
      )}
      {"slot" in record ? (
        <p className="os-t-caption">Slot {record.slot} · {record.blockTime ? <Time at={record.blockTime} /> : "Block time unavailable"}</p>
      ) : null}
      <Account label="Signature" address={record.signature} />
      {recent && "slot" in record ? (
        <a href={explorerUrl(settings, "tx", record.signature)} target="_blank" rel="noreferrer" className="s15-transfer-link">
          View transaction in explorer
        </a>
      ) : null}
    </article>
  );
}

function Results({ read, target }: { read: TransferRead; target: TransferTarget }) {
  const { settings } = useSettings();
  const recent = read.request.kind === "recent";
  return (
    <>
      {read.issue ? (
        <>
          <p role="alert">{transferIssues[read.issue]}</p>
          {read.request.kind === "signature" ? <Account label="Requested signature" address={read.request.signature} /> : null}
        </>
      )
        : !read.records.length ? <p>Neither provider returned any finalized references. Older activity may be unavailable.</p>
        : read.records.map(record => <RecordView key={record.signature} record={record} target={target} recent={recent} />)}
      {!recent && read.records.some(r => "slot" in r) ? (
        // Pasted signatures must never appear in a URL, even after a successful lookup.
        <a href={explorerUrl(settings, "address", target.address)} target="_blank" rel="noreferrer" className="s15-transfer-link">
          View account in explorer
        </a>
      ) : null}
    </>
  );
}

function incomplete(read: TransferRead): boolean {
  return !!read.issue || read.records.some(r => "issue" in r);
}

export function TransferResults({ target }: { target: TransferTarget }) {
  const { settings } = useSettings();
  const [text, setText] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [checking, setChecking] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [current, setCurrent] = useState<TransferRead>();
  const [earlier, setEarlier] = useState<TransferRead>();
  const active = useRef<AbortController | null>(null);
  const status = useRef<HTMLHeadingElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (checking) cancel.current?.focus();
    else if (current || cancelled) status.current?.focus();
  }, [checking, current, cancelled]);

  function keepEarlier() {
    // A failed retry must not evict the last observation with matched records.
    if (current && (!earlier || !incomplete(current) || current.records.some(r => "slot" in r))) setEarlier(current);
    setCurrent(undefined);
  }
  function stop() {
    active.current?.abort();
    active.current = null;
    setChecking(false);
    setCancelled(true);
  }
  async function check(request: TransferRequest) {
    if (active.current) return;
    if (request.kind === "signature" && !validTransferSignature(request.signature)) {
      setInvalid(true);
      input.current?.focus();
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setInvalid(false);
    setChecking(true);
    setCancelled(false);
    keepEarlier();
    const result = await readTransfers(settings, target, request, controller.signal).catch(() => null);
    if (controller.signal.aborted || active.current !== controller) return;
    active.current = null;
    setChecking(false);
    if (result) setCurrent(result);
    else setCancelled(true);
  }
  const pasted = () => void check({ kind: "signature", signature: text });
  return (
    <div className="s15-form">
      <div className="s15-field">
        <label htmlFor="s15-transfer-input" className="os-t-label">Transaction signature</label>
        <input type="text" id="s15-transfer-input" ref={input} className="s15-input" data-testid="s15-transfer-input"
          maxLength={128} autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} enterKeyHint="search"
          aria-invalid={invalid} aria-describedby="s15-transfer-help" value={text} disabled={checking}
          placeholder="Paste a Solana signature" onChange={e => {
            setText(e.target.value);
            setInvalid(false);
            keepEarlier();
            setCancelled(false);
          }}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); pasted(); } }} />
        <p id="s15-transfer-help" className="os-t-caption" role={invalid ? "alert" : undefined}>
          {invalid ? "Enter a complete base58 transaction signature." : "Only the two providers receive the signature. This app does not save it."}
        </p>
      </div>
      {!checking ? (
        <div className="s15-transfer-actions">
          <Button onClick={pasted} disabled={!text} testId="s15-transfer-check">Check signature</Button>
          <Button onClick={() => void check({ kind: "recent" })} testId="s15-transfer-recent">Latest {RECENT_LIMIT}</Button>
        </div>
      ) : (
        <div className="s15-transfer-actions">
          <span role="status">Checking both providers…</span>
          <button ref={cancel} type="button" onClick={stop} data-testid="s15-transfer-cancel" className="s15-find os-t-body">Cancel</button>
        </div>
      )}
      <p className="os-t-caption">Recent results cover finalized references to this exact account. Older records may be missing.</p>
      {current || cancelled ? (
        <section className="s15-form" data-testid="s15-transfer-current">
          <h3 className="os-t-heading" ref={status} tabIndex={-1} aria-live="polite">
            {cancelled ? "Check cancelled" : current?.request.kind === "recent" ? "Latest references" : "Signature check"}
          </h3>
          {current ? (
            <>
              <div className="s15-transfer-actions">
                <span className="os-t-caption">{current.issue ? "Attempted" : "Checked"} <Time at={current.finishedAt} /></span>
                <Button testId="s15-transfer-refresh" onClick={() => void check(current.request)}>{incomplete(current) ? "Retry" : "Refresh"}</Button>
              </div>
              <Results read={current} target={target} />
            </>
          ) : null}
        </section>
      ) : null}
      {earlier ? (
        <details key={earlier.startedAt} className="s15-transfer-earlier" data-testid="s15-transfer-earlier">
          <summary className="os-t-caption">Earlier {earlier.request.kind === "recent" ? "references" : "signature check"} · <Time at={earlier.finishedAt} /></summary>
          <p className="os-t-caption">These records are from the earlier check.</p>
          <Results read={earlier} target={target} />
        </details>
      ) : null}
    </div>
  );
}
