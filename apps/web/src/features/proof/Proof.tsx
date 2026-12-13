import { useQuery } from "@tanstack/react-query";
import { Button, Glyph, KeyText, ToneTag } from "@opensquadron/ui-web";
import { Link, explorerUrl, useSettings } from "../../app/index.ts";
import type { ProofIndex, Receipt, ReceiptGroup } from "./records.ts";
import { proofQuery } from "./source.ts";
import "./proof.css";

function Result({ receipt, index }: { receipt: Receipt; index: number }) {
  if (receipt.succeeded === false) {
    return (
      <ToneTag tone="stop" glyph="bang" testId={`proof-refused-${index}`}>
        Failed{receipt.failureName ? ` · ${receipt.failureName}` : ""}
      </ToneTag>
    );
  }
  return receipt.succeeded === true
    ? <ToneTag tone="pass" glyph="check">Succeeded</ToneTag>
    : <ToneTag tone="muted">Result unknown</ToneTag>;
}

function Group({ group, offset }: { group: ReceiptGroup; offset: number }) {
  const { settings } = useSettings();
  const id = `proof-${group.id}`;
  return (
    <section className="pf-section" aria-labelledby={id} data-testid={`proof-file-${group.id}`}>
      <div className="pf-head">
        <h2 id={id} className="os-t-heading">{group.title}</h2>
        {import.meta.env.DEV && group.squadron ? (
          <Link to={`/s/${group.squadron}`} className="os-btn os-btn--line os-btn--small" data-testid={`proof-open-${group.id}`}>
            Open squadron <Glyph name="right" />
          </Link>
        ) : null}
      </div>
      <ol className="pf-list os-card">
        {group.receipts.map((receipt, i) => {
          const index = offset + i;
          const name = `${group.title}, ${receipt.label}`;
          // The archived transactions remain on mainnet even while browsing a devnet account.
          const href = explorerUrl({ ...settings, network: "mainnet-beta" }, "tx", receipt.signature);
          return (
            <li className="pf-row" key={index} data-testid={`proof-row-${index}`}>
              <div className="pf-action">
                <span className="os-t-label">{receipt.label}</span>
                <Result receipt={receipt} index={index} />
              </div>
              <div className="pf-key" role="group" aria-label={`Signature for ${name}`}>
                <KeyText value={receipt.signature} testId={`proof-signature-${index}`} />
                {receipt.slot !== undefined ? <span className="os-t-caption os-muted">Slot {receipt.slot}</span> : null}
              </div>
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="os-btn os-btn--line os-btn--small pf-go"
                aria-label={`Open ${name} in Explorer`}
                data-testid={`proof-explorer-${index}`}
              >
                Explorer <Glyph name="external" />
              </a>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Receipts({ proof }: { proof: ProofIndex }) {
  const { rehearsal, groups } = proof;
  const count = groups.reduce((n, group) => n + group.receipts.length, 0);
  if (!count) {
    return (
      <div className="pf-note os-card" data-testid="proof-empty">
        <p className="os-t-body">No transaction signatures have been published yet.</p>
        <Link to="/" className="os-btn os-btn--line os-btn--small">Back to home</Link>
      </div>
    );
  }
  let offset = 0;
  return (
    <>
      {rehearsal ? (
        <div className="pf-intro" data-testid="proof-rehearsal">
          <div className="pf-meta os-t-body-small">
            <ToneTag tone="ink">Mainnet rehearsal</ToneTag>
            <span>{rehearsal.venue}</span>
            <span>Run {rehearsal.run}</span>
            <time dateTime={rehearsal.collectedAt}>
              {new Date(rehearsal.collectedAt).toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" })}
            </time>
          </div>
          <p className="os-t-body">
            Members used injected wallets for this rehearsal on Solana mainnet.
            Check each recorded result in Explorer.
          </p>
          <p className="os-t-body-small os-muted">
            {count} {count === 1 ? "signature" : "signatures"} from <code className="os-t-mono-small">{rehearsal.source}</code>
          </p>
        </div>
      ) : null}
      {proof.notice ? <p role="note" className="os-t-body">{proof.notice}</p> : null}
      {groups.map((group) => {
        const start = offset;
        offset += group.receipts.length;
        return <Group key={group.id} group={group} offset={start} />;
      })}
      {rehearsal ? (
        <p className="os-t-body-small os-muted">
          To check the repository records against the chain, run <code className="os-t-mono-small">npm run verify</code> from the project root.
        </p>
      ) : null}
    </>
  );
}

export function Proof() {
  const files = useQuery(proofQuery);
  return (
    <div className="pf-proof" data-testid="proof">
      <h1 className="os-t-page-title">Proof</h1>
      {files.isPending ? (
        <div role="status" aria-busy="true" className="pf-note os-card" data-testid="proof-loading">
          <span className="os-t-body os-muted">Loading transaction records…</span>
          <span className="pf-bar" aria-hidden="true" />
          <span className="pf-bar" aria-hidden="true" />
        </div>
      ) : files.isError ? (
        <div className="pf-note os-card" role="alert" data-testid="proof-error">
          <p className="os-t-body">Couldn’t load the transaction records.</p>
          <Button small tone="secondary" onClick={() => void files.refetch()} testId="proof-retry">Try again</Button>
        </div>
      ) : (
        <Receipts proof={files.data} />
      )}
    </div>
  );
}
