/**
 * S06 Assets and receive (docs/design/screens/cut1/S06-assets.md).
 *
 * Design intent: a signer sees what each vault holds, at what price from which source and how old,
 * and can receive more. Targets (numeric, from the spec): vault selector top edge at most 0.16 of
 * the window height at 390 px and 0.18 at 1280; first asset row top at most 0.34 and 0.30; asset
 * row at least 60 px and 52 px; logo 28 px and 24 px; amount and value on one line down to 320 px
 * and at font scale 1.3; receive code 0.6 of the window width on a phone and 200 px on desktop.
 * One filled action, "Receive". Prices never appear without their source and age.
 *
 * Data comes only through the hooks of src/data/api. Every state is built here: loading (the real
 * rows as stand-ins), empty, error with a retry, old prices, watch-only (no Send).
 */
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { Button, KitStyles, SectionHead } from "@opensquadron/ui-web";
import { Link, navigate, useIdentity, useLocation, useParams } from "../../app/index.ts";
import { useBalances, usePositions, useSquadron } from "../../data/api/index.ts";
import { AssetRowView, STAND_IN_ASSET, STAND_IN_VENUE, TotalRow, VenueRowView } from "./Rows.tsx";
import { ReceiveSheet } from "./Receive.tsx";
import { Segmented } from "./Segmented.tsx";
import { holdings, resolveSelection, vaultOptions, venueRows } from "./model.ts";
import type { VaultOption } from "./model.ts";
import "./assets.css";

/** Prices carry their age; a clock that ticks once a second keeps "4 s" honest. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const STAND_IN_VAULTS: VaultOption[] = [
  { index: 0, address: "", label: "Vault 0" },
  { index: 1, address: "", label: "Vault 1" },
];

function ErrorLine({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="s06-state s06-state--error" role="alert" data-testid="s06-error">
      <p className="os-t-body">Could not read balances from either endpoint.</p>
      <Button small onClick={onRetry} testId="s06-retry">
        Try again
      </Button>
    </div>
  );
}

function Group({ title, children, id }: { title: string; children: ReactNode; id: string }) {
  return (
    <section className="s06-group" aria-labelledby={id}>
      <SectionHead title={title} id={id} />
      {children}
    </section>
  );
}

export function Assets() {
  const { multisig = "" } = useParams();
  const { identity } = useIdentity();
  const { pathname, search } = useLocation();
  const now = useNow();
  const [receiving, setReceiving] = useState(false);

  const squadron = useSquadron({ multisig });
  const balances = useBalances({ multisig });
  const positions = usePositions({ multisig });

  const vaults = useMemo(() => (squadron.data ? vaultOptions(squadron.data) : []), [squadron.data]);
  const selection = resolveSelection(new URLSearchParams(search).get("vault"), vaults);
  const select = (value: string) => {
    const params = new URLSearchParams(search);
    params.set("vault", value);
    navigate(`${pathname}?${params.toString()}`, { replace: true });
  };

  const held = useMemo(() => (balances.data ? holdings(balances.data, selection) : null), [balances.data, selection]);
  const venues = useMemo(
    () => (balances.data && positions.data && squadron.data ? venueRows(balances.data, positions.data, squadron.data, selection) : null),
    [balances.data, positions.data, squadron.data, selection],
  );

  const loading = squadron.isPending || balances.isPending;
  const failed = !loading && (squadron.isError || balances.isError) && !(squadron.data && balances.data);
  const refetchFailed = !loading && !failed && (squadron.isError || balances.isError);
  const retry = () => {
    void squadron.refetch();
    void balances.refetch();
    void positions.refetch();
  };

  const segments = [{ value: "all", label: "All vaults" }, ...vaults.map((v) => ({ value: String(v.index), label: v.label }))];
  const receiveFrom = selection === "all" ? (vaults[0]?.index ?? 0) : selection;
  const ready = !loading && !failed && squadron.data !== undefined;
  const watchOnly = identity.mode === "watch";

  return (
    <>
      <KitStyles />
      <div className="s06" data-testid="s06" aria-busy={loading || undefined}>
        <div className="s06-page">
        <header className="s06-head">
          <h1 className="s06-title os-t-title">Assets</h1>
          <div className="s06-actions">
            <Button tone="primary" onClick={() => setReceiving(true)} disabled={!ready || vaults.length === 0} testId="s06-receive" aria-haspopup="dialog">
              Receive
            </Button>
            {watchOnly ? null : (
              <Link to={`/s/${encodeURIComponent(multisig)}/send`} className="os-btn os-btn--secondary s06-send" data-testid="s06-send">
                Send
              </Link>
            )}
          </div>
        </header>

        <Segmented
          label="Vault"
          testId="s06-vault-select"
          segments={ready ? segments : STAND_IN_VAULTS.map((v) => ({ value: String(v.index), label: v.label }))}
          value={ready ? (selection === "all" ? "all" : String(selection)) : "0"}
          onChange={select}
          disabled={!ready}
        />

        {failed ? (
          <ErrorLine onRetry={retry} />
        ) : loading || !held ? (
          <>
            <Group title="In vaults" id="s06-in-vaults">
              <ul className="s06-list" data-testid="s06-loading">
                {[0, 1, 2].map((i) => (
                  <AssetRowView key={i} row={STAND_IN_ASSET} now={now} skeleton />
                ))}
              </ul>
            </Group>
            <Group title="At venues" id="s06-at-venues">
              <ul className="s06-vlist">
                <VenueRowView row={STAND_IN_VENUE} href="" testId="" skeleton />
              </ul>
            </Group>
          </>
        ) : (
          <>
            {refetchFailed ? <ErrorLine onRetry={retry} /> : null}
            {held.rows.length === 0 ? (
              <div className="s06-state" data-testid="s06-empty">
                <h2 className="os-t-heading">This vault is empty</h2>
                <p className="os-t-body os-muted">Receive assets with the vault address.</p>
                <Button tone="primary" small onClick={() => setReceiving(true)} testId="s06-empty-receive">
                  Receive
                </Button>
              </div>
            ) : (
              <Group title="In vaults" id="s06-in-vaults">
                <ul className="s06-list" data-testid="s06-in-vaults">
                  {held.rows.map((row) => (
                    <AssetRowView key={row.key} row={row} now={now} />
                  ))}
                  <TotalRow text={held.totalText} testId="s06-in-vaults-total" />
                </ul>
              </Group>
            )}
            {positions.isError ? (
              <Group title="At venues" id="s06-at-venues">
                <ErrorLine onRetry={retry} />
              </Group>
            ) : venues && venues.rows.length > 0 ? (
              <Group title="At venues" id="s06-at-venues">
                <ul className="s06-vlist" data-testid="s06-at-venues">
                  {venues.rows.map((row, i, all) => (
                    <VenueRowView
                      key={row.key}
                      row={row}
                      href={`/s/${encodeURIComponent(multisig)}/positions`}
                      testId={all.filter((r) => r.venue === row.venue).length > 1 ? `s06-venue-${row.venue}-${i}` : `s06-venue-${row.venue}`}
                    />
                  ))}
                  <TotalRow text={venues.totalText} testId="s06-at-venues-total" />
                </ul>
              </Group>
            ) : null}
          </>
        )}
        </div>
      </div>
      {ready && vaults.length > 0 ? <ReceiveSheet open={receiving} onClose={() => setReceiving(false)} vaults={vaults} initial={receiveFrom} /> : null}
    </>
  );
}
