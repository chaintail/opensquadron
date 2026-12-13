import { useEffect, useRef, useState } from "react";
import { Button, Glyph, Sheet } from "@opensquadron/ui-web";
import { paymentExample, type Chapter } from "./paymentExample.ts";

const next = {
  proposed: { label: "Show Leo’s vote", chapter: "approved" },
  approved: { label: "Show execution", chapter: "executed" },
  executed: { label: "Start over", chapter: "proposed" },
} as const;

function ClubPayment({ leave }: { leave: () => void }) {
  const [chapter, setChapter] = useState<Chapter>("proposed");
  const { opening, rental, after, balance, voters, approvals, threshold, needed, executed } = paymentExample(chapter);
  return <div className="lp-payment">
    <div>
      <p className="os-t-body">A film club wants to pay {String(rental)} SOL to rent a screening room.</p>
      <p className="os-t-body-small os-muted">Fictional funds. Nothing is signed or sent.</p>
    </div>
    <div>
      <dl className="lp-maths os-t-body-small" data-testid="example-maths">
        <div><dt>{executed ? "Starting balance" : "Vault now"}</dt><dd>{String(opening)} SOL</dd></div>
        <div><dt>Room rental</dt><dd>−{String(rental)} SOL</dd></div>
        <div><dt>{executed ? "Vault now" : "After execution"}</dt><dd>{String(after)} SOL</dd></div>
      </dl>
      <p className="os-t-caption os-muted">Network fees are paid separately in this example.</p>
    </div>
    <div role="status" aria-atomic="true" data-testid="example-status">
      <h3 className="os-t-heading">{executed ? "Executed in this example" : `${approvals.length} of ${threshold} approvals`}</h3>
      <p className="os-t-body-small">{executed
        ? `Uma executed the payment after Mia and Leo approved it. The club has ${balance} SOL left.`
        : needed
          ? `Mia approved. The club needs ${needed} more vote from Leo or Uma.`
          : `No more votes needed. All ${balance} SOL stay in the vault until an authorized member executes the payment.`}</p>
      <ul className="lp-voters os-t-body-small" aria-label="Voters">
        {voters.map(name => {
          const approved = approvals.includes(name);
          return <li key={name} data-approved={approved}>
            {approved ? <Glyph name="check" /> : null}
            {name}<span className="os-sr">{approved ? " approved" : " has not voted"}</span>
          </li>;
        })}
      </ul>
    </div>
    {executed ? <p className="os-t-body-small os-muted">
      To check a real address, choose Add a squadron on Home. Two independent Solana providers must agree on the account.
      You can check them in Settings under Help and setup.
    </p> : null}
    <div className="lp-example-actions">
      <Button tone="primary" onClick={() => setChapter(next[chapter].chapter)} testId="example-next">{next[chapter].label}</Button>
      <Button tone="quiet" onClick={leave} testId="example-exit">Leave example</Button>
    </div>
  </div>;
}

export function PaymentExample() {
  const [open, setOpen] = useState(false);
  const entry = useRef<string | null>(null);
  useEffect(() => {
    const dismiss = () => {
      entry.current = null;
      setOpen(false);
    };
    window.addEventListener("popstate", dismiss);
    return () => window.removeEventListener("popstate", dismiss);
  }, []);
  const show = () => {
    if (open) return;
    // A same-URL entry lets browser Back close the sheet without recording a lesson or step.
    try {
      window.history.pushState(window.history.state, "");
      entry.current = window.location.href;
    } catch {
      entry.current = null;
    }
    setOpen(true);
  };
  const leave = () => {
    const ownsEntry = entry.current === window.location.href;
    entry.current = null;
    setOpen(false);
    if (ownsEntry) window.history.back();
  };
  return <>
    <div className="lp-example-entry">
      <button type="button" className="os-link os-t-label" aria-haspopup="dialog" aria-describedby="lp-example-note" onClick={show} data-testid="landing-example">
        Explore a payment example <Glyph name="right" />
      </button>
      <span className="os-t-body-small os-muted" id="lp-example-note">No wallet or setup needed.</span>
    </div>
    <Sheet open={open} title="Local payment example" label="Local payment example" testId="example-sheet" onClose={leave}>
      {open ? <ClubPayment leave={leave} /> : null}
    </Sheet>
  </>;
}
