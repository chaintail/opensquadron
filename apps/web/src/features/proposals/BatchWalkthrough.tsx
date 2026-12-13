import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ProposalView } from "@opensquadron/contracts";
import { Button, KeyText } from "@opensquadron/ui-web";
import { ReadErrorText } from "../../app/index.ts";
import { BATCH_WINDOW, useBatchReview } from "../../data/api/index.ts";
import type { BatchItem, BatchReview } from "../../data/api/index.ts";
import { ActionLines, Flags, RawIx } from "./ActionFacts.tsx";
import { batchFailure, batchIdentity, consistentProgress, firstInGroup, itemNumber, outstanding } from "./batch.ts";
import { missingBatchItem } from "./batchBallot.ts";
import { useBatchRecord } from "./BatchRecord.tsx";
import { proposalDescription, rawInstructions } from "./model.ts";
import "./batch.css";

interface Props {
  proposal: ProposalView;
  vote: ReactNode;
  refreshing: boolean;
  onRefresh: () => Promise<unknown>;
}

function Item({ item, state }: { item: BatchItem; state: string }) {
  const message = useMemo(() => rawInstructions(item.innerMessageB64), [item.innerMessageB64]);
  const id = "s10-batch-item-" + item.ordinal;
  return (
    <li className="pd-item os-card" data-testid={id}>
      <div className="pd-item-head">
        <h3 id={id} tabIndex={-1} className="os-t-heading">Item {item.ordinal}</h3>
        <span className="os-t-label" data-testid={id + "-status"}>{state}</span>
      </div>
      <p className="os-t-caption">Account <KeyText value={item.address} full /></p>
      <Flags p={item} scope={id} />
      {!item.actions.length ? <p className="os-t-body-small">No actions could be decoded for this item.</p> : null}
      {item.actions.map((a, i) => (
        <div key={i} className={`pd-ix${a.kind === "unknown" ? " pd-ix--unknown" : ""}`}>
          <div className="pd-ix__top">
            <span className="pd-ix__n os-t-mono-small">{i + 1}</span>
            <span><b className="os-t-label"><bdi>{proposalDescription(a).title}</bdi></b></span>
          </div>
          <ActionLines p={item} a={a} />
        </div>
      ))}
      {message?.length ? <details data-testid={id + "-raw"}>
        <summary className="os-t-label">Raw instructions for item {item.ordinal}</summary>
        {message.map((ix, i) => <div key={i}>
          <h4 className="os-t-label">Instruction {i + 1}</h4>
          <RawIx ix={ix} full />
        </div>)}
      </details> : <p className="os-t-caption">Raw instructions unavailable for this item.</p>}
    </li>
  );
}

function FindItem({ size, go }: { size?: number; go: (n: number) => void }) {
  const [input, setInput] = useState("");
  const [error, setError] = useState(false);
  return <form className="pd-batch-find" onSubmit={event => {
    event.preventDefault();
    const n = itemNumber(input.trim(), size);
    setError(n === null);
    if (n !== null) go(n);
  }}>
    <label className="os-t-body-small">Item number
      <input inputMode="numeric" autoComplete="off" maxLength={20}
        value={input} aria-invalid={error} onChange={event => { setInput(event.target.value); setError(false); }} />
    </label>
    <Button small type="submit" testId="s10-batch-find">Find item</Button>
    {error && <p className="os-t-body-small" role="alert">{size
      ? `Enter a whole number from 1 to ${size}.` : "Enter a positive item number."}</p>}
  </form>;
}

function focusItem(n: number) {
  const target = document.getElementById("s10-batch-item-" + n);
  if (!target) return false;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "start" });
  return true;
}

function Items({ proposal, page, go, vote, record }: {
  proposal: ProposalView; page: BatchReview; go: (n: number) => void; vote: ReactNode; record: ReactNode;
}) {
  const { first, size, items, executed } = page;
  const last = first + items.length - 1;
  const next = outstanding(proposal, page);
  const homes = page.read.endpoints.map(value => new URL(value).host);
  const source = <p className="os-t-caption">
    Accounts matched on {homes[0]} and {homes[1]}. This check covers {size ? `items ${first}–${last}` : "the empty batch"}.
  </p>;
  if (!size) return <div data-testid="s10-batch-empty">
    <p role="status" className="os-t-body">This batch has no items.</p>
    {source}
  </div>;
  return <>
    <p role="status" className="os-t-body" data-testid="s10-batch-progress">
      <b>{executed} of {size} executed.</b>{" "}
      {executed === size ? "All items executed."
        : next === null ? "The remaining items cannot execute."
        : proposal.status === "approved" ? `Item ${next} is next in order.` : "Execution requires approval."}
    </p>
    {source}
    {vote}
    {(size > BATCH_WINDOW || next !== null && next !== first) && <>
      <nav aria-label="Batch pages">
        {first > 1 && <Button small testId="s10-batch-prev" onClick={() => go(first - BATCH_WINDOW)}>Previous items</Button>}
        {last < size && <Button small testId="s10-batch-next" onClick={() => go(last + 1)}>Next items</Button>}
        {next !== null && next !== first && <Button small testId="s10-batch-outstanding" onClick={() => go(next)}>
          Go to item {next}
        </Button>}
      </nav>
      {size > BATCH_WINDOW && <FindItem size={size} go={go} />}
    </>}
    {record}
    <ol className="pd-batch-items" start={first}>
      {items.map(item => <Item key={item.address} item={item}
        state={item.ordinal <= executed ? "Executed" :
          proposal.status === "approved" && item.ordinal === next ? "Next in order" : "Not executed"} />)}
    </ol>
    {size > BATCH_WINDOW && <Button small onClick={() => document.getElementById("pd-batch-head")?.focus()}>
      Back to batch controls
    </Button>}
  </>;
}

function WindowRead({ proposal, first, go, focus, vote }: {
  vote: ReactNode;
  proposal: ProposalView; first: number; go: (n: number) => void; focus: { current: number | null };
}) {
  const query = useBatchReview(proposal, first);
  const page = query.data;
  const unavailable = query.fetchStatus !== "idle" || !query.isFetchedAfterMount;
  const verified = !unavailable && !query.isError && !!page && consistentProgress(proposal.status, page);
  const record = useBatchRecord(proposal, verified ? page : undefined, async () => {
    const result = await query.refetch();
    return result.isSuccess && result.fetchStatus === "idle" ? result.data : undefined;
  });
  useEffect(() => {
    if (verified && focus.current !== null && focusItem(focus.current)) focus.current = null;
  }, [verified, focus]);
  if (query.fetchStatus === "paused") return <p role="status">Waiting for a connection to check the items.</p>;
  if (unavailable) return <p role="status" data-testid="s10-batch-loading">Checking the group starting at item {first}…</p>;
  if (!verified) return <>
    <p className="os-t-body-small" role="alert" data-testid="s10-batch-error">
      <ReadErrorText error={query.error} fallback={batchFailure(query.error)} />
    </p>
    {missingBatchItem(proposal, query.error) && <>
      <p className="os-t-body-small">Progress is unavailable until the batch can be checked again.</p>
      {vote}
    </>}
    {first > 1 && <Button small testId="s10-batch-first" onClick={() => go(1)}>First items</Button>}
    <FindItem go={go} />
  </>;
  return <Items proposal={proposal} page={page} go={go} vote={vote} record={record} />;
}

function Reader({ proposal, refreshing, onRefresh, vote }: Props) {
  const [first, setFirst] = useState(1);
  const [reload, setReload] = useState(0);
  const [checking, setChecking] = useState(false);
  const focus = useRef<number | null>(null);
  const refresh = async () => {
    setChecking(true);
    try {
      await onRefresh();
    } finally {
      setReload(n => n + 1);
      setChecking(false);
    }
  };
  const go = (n: number) => {
    if (focusItem(n)) return;
    focus.current = n;
    document.getElementById("pd-batch-head")?.focus();
    if (firstInGroup(n) === first) void refresh();
    else setFirst(firstInGroup(n));
  };
  return <section className="pd-sec pd-batch" data-testid="s10-batch" aria-labelledby="pd-batch-head">
    <div className="pd-item-head">
      <h2 className="os-t-heading" id="pd-batch-head" tabIndex={-1}>Batch items</h2>
      <Button small testId="s10-batch-refresh" disabled={refreshing || checking} onClick={() => void refresh()}>Refresh batch</Button>
    </div>
    <p className="os-t-body-small">
      This app can’t simulate the full batch, approve it or execute it.
    </p>
    {proposal.status === "cancelled" && <p className="os-t-body-small">Cancellation stops later items. Earlier executions still stand.</p>}
    {proposal.memo && <p className="pd-memo os-t-body-small">Memo · <bdi>{proposal.memo}</bdi></p>}
    {!proposal.read.match ? <p role="alert">The proposal reads disagree. Refresh before inspecting the items.</p>
      : refreshing || checking ? <p role="status">Checking the proposal and members…</p>
      : <WindowRead key={first + "/" + reload} first={first} proposal={proposal} go={go} focus={focus} vote={vote} />}
  </section>;
}

export function BatchWalkthrough(props: Props) {
  return <Reader key={batchIdentity(props.proposal)} {...props} />;
}
