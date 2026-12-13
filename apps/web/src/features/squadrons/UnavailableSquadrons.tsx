import type { ReactNode } from "react";
import { Button, Glyph } from "@opensquadron/ui-web";
import { isAddress, Link, useSettings } from "../../app/index.ts";
import type { useAvailableSquadrons } from "../../data/api/index.ts";
import "./unavailable.css";

interface Props {
  query: Pick<ReturnType<typeof useAvailableSquadrons>, "unavailable" | "isFetching" | "refetch">;
  testId: string;
  addresses?: readonly string[];
  names?: Readonly<Record<string, string>>;
  controls?: (key: string) => ReactNode;
}

/** An address from discovery is only a lead. A direct read never adds it or changes the wallet. */
export function UnavailableSquadrons({ query, testId, addresses = query.unavailable, names, controls }: Props) {
  const { settings } = useSettings();
  if (!addresses.length) return null;
  const network = settings.network === "devnet" ? "Devnet" : "Mainnet";
  return (
    <section className="os-card os-unavailable" aria-label="Unavailable addresses" data-testid={testId}>
      <div className="os-unavailable-head">
        <span className="os-t-body-small" role="status">
          Couldn’t verify {addresses.length === 1 ? "this address" : "these addresses"} on {network}.
        </span>
        <Button small tone="secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>
          {query.isFetching ? "Checking…" : "Retry list"}
        </Button>
      </div>
      <ul>
        {addresses.map(key => (
          <li key={key}>
            {isAddress(key) ? <>
              <Link to={`/s/${key}`} className="os-unavailable-link">
                {names?.[key] ? <bdi className="os-t-label">{names[key]}</bdi> : null}
                <bdi className="os-t-mono-small os-muted" dir="ltr">{key}</bdi>
                <span className="os-t-label">Read directly <Glyph name="right" /></span>
              </Link>
              {controls?.(key)}
            </> : <span className="os-t-body-small os-muted">Invalid address</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
