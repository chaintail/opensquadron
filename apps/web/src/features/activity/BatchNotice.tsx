import type { ProposalView } from "@opensquadron/contracts";
import { Link } from "../../app/index.ts";
import { statusWord } from "./model.ts";

interface Props {
  pending: readonly ProposalView[];
}

export function BatchNotice({ pending }: Props) {
  const review = (p: ProposalView) => (
    <li key={p.index}>
      <Link className="os-t-label" to={`/s/${encodeURIComponent(p.multisig)}/proposals/${p.index}`}
        data-testid={"s15-batch-review-" + p.index}>
        Batch #{p.index} · {p.status === "approved" ? "Approved" : statusWord(p)}
      </Link>
    </li>
  );
  return <section className="s15-batches os-card" data-testid="s15-batches" aria-labelledby="s15-batches-heading">
    <h2 id="s15-batches-heading" className="os-t-heading">Batch activity</h2>
    {pending.length > 0 && <p className="os-t-body-small">
      Approved and cancelled batches may have executed some items. Cancellation only stops the remaining items.
      Open a batch to check its progress.
    </p>}
    {pending.length > 0 && <ul>{pending.slice(0, 3).map(review)}</ul>}
    {pending.length > 3 && <details>
      <summary className="os-t-label">Show {pending.length - 3} more</summary>
      <ul>{pending.slice(3).map(review)}</ul>
    </details>}
    <p className="os-t-body-small" id="s15-batch-export-scope" data-testid="s15-batch-export-scope">
      Exports include fully executed proposals only. Individual batch items and batch totals are excluded.
    </p>
  </section>;
}
