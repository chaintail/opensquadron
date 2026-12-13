/** S06. Every receive, send and swap action follows the current vault snapshot. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { Button, EmptyState, KitStyles, MoneyDisplay, SectionHead, shortKey } from "@opensquadron/ui-web";
import { navigate, ReadErrorText, readWait, useIdentity, useLocation, useParams, useSettings } from "../../app/index.ts";
import { useAccountBalances, useVenueAccounts, useSquadron } from "../../data/api/index.ts";
import { accountGroups } from "../send/index.ts";
import { FindVault } from "./FindVault.tsx";
import { Qr } from "./Qr.tsx";
import { AssetRowView, STAND_IN_ASSET, STAND_IN_VENUE, TotalRow, VenueRowView } from "./Rows.tsx";
import { HoldingSheet, TransferLinks } from "./Holding.tsx";
import { HoldingsHead } from "./Prices.tsx";
import { AddressActions, AddressText, ReceiveSheet } from "./Receive.tsx";
import { Segmented } from "./Segmented.tsx";
import { holdings, isOld, matchingBalances, resolveSelection, validVaults, vaultOptions, venueRows } from "./model.ts";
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

function ErrorLine({ onRetry, error, retrying = false, offline, venue }: {
  onRetry: () => void; error?: unknown; retrying?: boolean; offline?: boolean; venue?: boolean;
}) {
  return (
    <div className="s06-state s06-state--error" role="alert" data-testid="s06-error">
      <p className="os-t-body">{offline ? "Offline. Reconnect to refresh assets." :
        <ReadErrorText error={error} retrying={retrying}
          fallback={venue ? "Could not read venue accounts." : "Could not read balances from either endpoint."} />}</p>
      <Button small onClick={onRetry} testId="s06-retry">
        Try again
      </Button>
    </div>
  );
}

/** Shrinks a one-line hero figure when a very long total meets a narrow viewport (320 px). */
function useFit(target: RefObject<HTMLElement | null>, selector: string, key: string) {
  useLayoutEffect(() => {
    const box = target.current;
    const el = box?.querySelector<HTMLElement>(selector);
    if (!box || !el) return;
    const fit = () => {
      el.style.removeProperty("font-size");
      const avail = box.clientWidth;
      if (avail <= 0) return;
      for (let i = 0; i < 6 && el.scrollWidth > avail; i++) {
        const size = parseFloat(getComputedStyle(el).fontSize);
        el.style.fontSize = `${Math.floor((size * avail * 99) / el.scrollWidth) / 100}px`;
      }
    };
    fit();
    let width = box.clientWidth;
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    };
    void document.fonts?.ready.then(later);
    document.fonts?.addEventListener("loadingdone", later);
    const ro = new ResizeObserver(() => {
      if (box.clientWidth === width) return;
      width = box.clientWidth;
      later();
    });
    ro.observe(box);
    return () => {
      cancelAnimationFrame(frame);
      document.fonts?.removeEventListener("loadingdone", later);
      ro.disconnect();
    };
  }, [target, selector, key]);
}

function Group({ title, count, children, id }: { title: string; count?: number; children: ReactNode; id: string }) {
  return (
    <section className="s06-group" aria-labelledby={id}>
      <SectionHead variant="list" title={title} count={count} id={id} />
      {children}
    </section>
  );
}

function InlineReceiveCard({ vault, network, onOpen }: { vault: VaultOption; network: string; onOpen: () => void }) {
  return (
    <div className="os-card s06-inline-rx">
      <div className="s06-inline-rx__top">
        <button className="s06-inline-rx__qr" type="button" onClick={onOpen} aria-haspopup="dialog"
          aria-label={`Show QR code for ${vault.label}`}>
          <Qr text={vault.address} label={`${vault.label} address`} />
        </button>
        <div className="s06-inline-rx__meta">
          <p className="s06-inline-rx__title os-t-label">{network} address</p>
          <AddressText vault={vault} inline />
        </div>
      </div>
      <AddressActions key={vault.address} vault={vault} inline />
    </div>
  );
}

function AssetColHead() {
  return (
    <div className="s06-colhead os-t-table-head" aria-hidden="true">
      <span className="s06-colhead__asset">Asset</span>
      <span className="s06-colhead__amount">Amount</span>
      <span className="s06-colhead__price">Price</span>
      <span className="s06-colhead__value">Value</span>
      <span className="s06-colhead__share">Share</span>
    </div>
  );
}

export function Assets() {
  const { multisig = "" } = useParams();
  const { identity } = useIdentity();
  const { pathname, search } = useLocation();
  const now = Math.max(useNow(), Date.now());
  const { settings } = useSettings();
  const [receiving, setReceiving] = useState<{ index: number | null } | null>(null);
  const [detail, setDetail] = useState<{ mint: string; open: boolean } | null>(null);

  const squadron = useSquadron({ multisig });
  const balances = useAccountBalances({ multisig });
  const positions = useVenueAccounts({ multisig });

  const vaults = useMemo(() => (squadron.data ? vaultOptions(squadron.data) : []), [squadron.data]);
  const searchParams = new URLSearchParams(search);
  const requested = searchParams.getAll("vault");
  const find = searchParams.getAll("findVault");
  const closeFinder = (value?: string) => {
    if (value === undefined && !find.length) return;
    const params = new URLSearchParams(search);
    params.delete("findVault");
    if (value !== undefined) params.set("vault", value);
    navigate(params.size ? pathname + "?" + params.toString() : pathname, { replace: true });
  };
  const selection = requested.length > 1 ? null : resolveSelection(requested[0] ?? null, vaults);
  const select = (value: string) => {
    const params = new URLSearchParams(search);
    params.set("vault", value);
    navigate(`${pathname}?${params.toString()}`, { replace: true });
  };

  const consistent = useMemo(() => !!squadron.data && squadron.data.multisig === multisig && validVaults(vaults)
    && !!balances.data && matchingBalances(balances.data, vaults), [squadron.data, multisig, vaults, balances.data]);
  const held = useMemo(() => consistent && balances.data && selection !== null ? holdings(balances.data, selection, now) : null,
    [balances.data, selection, consistent, now]);
  const sources = useMemo(() => {
    const byVault = new Map(accountGroups(consistent && balances.data ? balances.data : [])
      .map(group => [`${group.index}/${group.asset.mint}`, group]));
    return (index: number, mint: string) => byVault.get(`${index}/${mint}`);
  }, [consistent, balances.data]);
  const venueMismatch = !!positions.data && !!squadron.data &&
    (positions.data.idle.some(row => !vaults.some(v => v.address === row.owner && v.index === row.vaultIndex)) ||
      positions.data.positions.some(p => !vaults.some(v => v.address === p.owner)));
  const venues = useMemo(
    () => consistent && !venueMismatch && balances.data && positions.data && squadron.data && selection !== null
      ? venueRows(balances.data, positions.data.positions, squadron.data, selection, now, positions.dataUpdatedAt, positions.data.idle) : null,
    [balances.data, positions.data, positions.dataUpdatedAt, squadron.data, selection, consistent, venueMismatch, now],
  );

  const squadronFailure = readWait(squadron);
  const balancesFailure = readWait(balances);
  const shownFailure = squadronFailure.failed ? squadronFailure : balancesFailure;
  const positionsFailure = readWait(positions);
  const paused = squadron.fetchStatus === "paused" || balances.fetchStatus === "paused";
  const venuePaused = positions.fetchStatus === "paused";
  // A failed first read is actionable even if the other provider hasn't finished.
  const blocked = paused || shownFailure.failed;
  const failed = blocked && !(squadron.data && balances.data);
  const loading = !failed && (squadron.isPending || balances.isPending);
  const refetchFailed = blocked && !failed;
  const tools = useRef<HTMLDivElement>(null);
  const retry = () => {
    // Retry removes its own button. Return to the visible vault controls immediately.
    tools.current?.focus();
    void squadron.refetch();
    void balances.refetch();
    void positions.refetch();
  };

  const canFind = !squadronFailure.failed && squadron.fetchStatus !== "paused" && squadron.data?.multisig === multisig &&
    vaults.some(v => v.index === 0) && validVaults(vaults);
  const segments = [{ value: "all", label: `All known (${vaults.length})` }, ...vaults.map((v) => ({ value: String(v.index), label: v.label }))];
  const activeVault = vaults.find((v) => v.index === selection);
  const ready = !loading && !failed && consistent && vaults.length > 0;
  const canReceive = ready && !refetchFailed && selection !== null;
  const canTransfer = canReceive && identity.mode !== "watch";
  const funded = activeVault && held?.rows.filter(row => sources(activeVault.index, row.key)?.available);
  const initialAsset = funded?.find((row) => !row.unknown) ?? funded?.[0];
  const scope = `${multisig}/${settings.network}/${selection}/${vaults.map((v) => v.address).join("/")}`;
  useLayoutEffect(() => {
    setReceiving(null);
    setDetail(null);
  }, [scope]);
  useLayoutEffect(() => {
    if (!canReceive) setReceiving(null);
    if (!held?.rows.some((row) => row.key === detail?.mint)) setDetail(null);
  }, [held, canReceive, detail?.mint]);

  const receive = () => setReceiving({ index: activeVault?.index ?? null });
  const receiveFor = (index: number) => {
    setDetail(null);
    setReceiving({ index });
  };
  const network = settings.network === "devnet" ? "Solana Devnet" : "Solana Mainnet";
  const contextLabel = selection === "all" ? `Across ${vaults.length} known vault${vaults.length === 1 ? "" : "s"}` : `In ${activeVault?.label ?? "vault"}`;
  const totalValue = held?.total ?? "0";
  const stale = held?.rows.some((row) => row.reading && isOld(row.reading, now));
  const unavailable = held?.totalText === "—";
  const warning = [unavailable ? "Prices unavailable" : held?.unpriced ? "Priced assets only" : "",
    stale ? "Includes old prices" : ""].filter(Boolean).join(" · ");
  const totalBox = useRef<HTMLDivElement>(null);
  useFit(totalBox, ".os-display", `${totalValue}:${selection}`);

  return (
    <>
      <KitStyles />
      {loading ? <span role="status" className="os-sr">Loading vault balances…</span> : null}
      <div className="s06" data-testid="s06" role="region" aria-label="Assets" aria-busy={loading || undefined}>
        <div className="s06-page">
        <h1 className="s06-title">Assets</h1>

        <div className="s06-vault-tools" role="group" aria-label="Vault selection" ref={tools} tabIndex={-1}>
          {ready || (loading && canFind) ? (
            <Segmented label="Vault" testId="s06-vault-select" segments={segments}
              value={String(selection ?? "")} onChange={select} />
          ) : loading ? (
            <div className="os-seg s06-seg s06-wait" data-testid="s06-vault-select" aria-hidden="true" />
          ) : null}
          <FindVault key={settings.network + "/" + multisig} network={settings.network} multisig={multisig}
            vaults={vaults} verified={canFind} selected={requested.length === 1 ? requested[0]! : null}
            autoOpen={find.length === 1 && find[0] === "1"} close={closeFinder} />
        </div>

        {loading || (ready && held) ? (
          <div className={activeVault && canReceive ? "s06-hero has-address" : "s06-hero"} aria-hidden={loading || undefined} inert={loading}>
            <div className="os-card s06-hero__main">
              <div className="s06-hero__context">
                <p className={loading ? "s06-context os-t-label is-skeleton" : "s06-context os-t-label"} data-testid="s06-vault-context">
                  <span>{contextLabel}{settings.network === "devnet" ? " · Devnet" : ""}</span>
                </p>
                {activeVault && canReceive ? (
                  <button type="button" className="s06-key os-t-mono-small" onClick={receive}
                    aria-label={`Show ${network} address for ${activeVault.label}`} aria-haspopup="dialog">
                    {shortKey(activeVault.address)}
                  </button>
                ) : null}
              </div>
              <div className={loading ? "s06-hero__total is-skeleton" : "s06-hero__total"} ref={totalBox}>
                {unavailable || held?.totalText.startsWith("<") ? (
                  <span className="os-display" data-testid="s06-vault-total">{held.totalText}</span>
                ) : <MoneyDisplay value={totalValue} rounding="halfEven" testId="s06-vault-total" />}
              </div>
              {warning ? <p className="s06-warning os-t-caption" role="status" data-testid="s06-price-note">{warning}</p> : null}
              <div className="s06-actions">
                <Button tone="primary" onClick={receive} disabled={!canReceive} testId="s06-receive" aria-haspopup="dialog">
                  Receive
                </Button>
                {canTransfer && activeVault && initialAsset ? (
                  <TransferLinks multisig={multisig} vault={activeVault} row={initialAsset}
                    group={sources(activeVault.index, initialAsset.key)} />
                ) : null}
              </div>
            </div>
            {activeVault && canReceive ? (
              <div className="s06-hero__qr">
                <InlineReceiveCard key={scope} vault={activeVault} network={network} onOpen={receive} />
              </div>
            ) : null}
          </div>
        ) : null}

        {failed ? (
          <ErrorLine onRetry={retry} error={shownFailure.error} retrying={shownFailure.retrying} offline={paused} />
        ) : loading ? (
          <>
            <Group title="Holdings" id="s06-in-vaults-head">
              <div className="os-card s06-surface s06-surface--assets">
                <AssetColHead />
                <ul className="s06-list" data-testid="s06-loading" aria-hidden="true" inert>
                  {[0, 1, 2].map((i) => (
                    <AssetRowView key={i} row={STAND_IN_ASSET} now={now} skeleton />
                  ))}
                </ul>
              </div>
            </Group>
            <Group title="Venue accounts" id="s06-at-venues-head">
              <div className="os-card s06-surface s06-surface--venues">
                <ul className="s06-vlist" aria-hidden="true" inert>
                  <VenueRowView row={STAND_IN_VENUE} href="" testId="" skeleton />
                </ul>
              </div>
            </Group>
          </>
        ) : !consistent || !vaults.length ? (
          <div className="s06-state s06-state--error" role="alert" data-testid="s06-inconsistent">
            <p className="os-t-body">{!vaults.length ? "No vault address is available." : "The balances and vaults don’t match. Refresh before continuing."}</p>
            <Button small onClick={retry}>Try again</Button>
          </div>
        ) : !held ? (
          <p className="s06-state os-t-body" role="alert" data-testid="s06-unavailable">This vault is unavailable. Choose a known vault or find one by index.</p>
        ) : (
          <>
            {refetchFailed ? <ErrorLine onRetry={retry} error={shownFailure.error} retrying={shownFailure.retrying} offline={paused} /> : null}
            {held.rows.length === 0 ? (
              <div className="os-card s06-empty-card">
                <EmptyState
                  title={!venues || positionsFailure.failed || venues.rows.length ? "No tokens held directly" : selection === "all" ? "These vaults are empty" : "This vault is empty"}
                  testId="s06-empty"
                  action={
                    <Button tone="primary" small disabled={!canReceive} onClick={receive} testId="s06-empty-receive">
                      Receive
                    </Button>
                  }
                >
                  Receive assets with the vault address.
                </EmptyState>
              </div>
            ) : (
              <section className="s06-group" aria-labelledby="s06-in-vaults-head">
                {refetchFailed || !balances.data || selection === null ? (
                  <SectionHead variant="list" title="Last known holdings" count={held.rows.length} id="s06-in-vaults-head" />
                ) : (
                  <HoldingsHead key={scope} rows={held.rows} balances={balances.data} selection={selection}
                    multisig={multisig} context={contextLabel} now={now} refresh={() => { void balances.refetch(); }} />
                )}
                <div className="os-card s06-surface s06-surface--assets">
                  <AssetColHead />
                  <ul className="s06-list" data-testid="s06-in-vaults">
                    {held.rows.map((row) => (
                      <AssetRowView key={row.key} row={row} now={now} onOpen={() => setDetail({ mint: row.key, open: true })} />
                    ))}
                    <TotalRow label={held.unpriced ? "Priced assets" : "Total"} text={held.totalText} testId="s06-in-vaults-total" />
                  </ul>
                </div>
              </section>
            )}
            {positionsFailure.failed || venuePaused || venueMismatch ? (
              <Group title="Venue accounts" id="s06-at-venues-head">
                <ErrorLine onRetry={retry} error={positionsFailure.error} retrying={positionsFailure.retrying} venue offline={venuePaused} />
              </Group>
            ) : positions.isPending ? (
              <Group title="Venue accounts" id="s06-at-venues-head">
                <p role="status" className="os-t-body-small">Loading venue accounts…</p>
              </Group>
            ) : venues && venues.rows.length > 0 ? (
              <Group title="Venue accounts" count={venues.rows.length} id="s06-at-venues-head">
                <div className="os-card s06-surface s06-surface--venues">
                  {venues.total === undefined && (
                    <p className="s06-warning os-t-caption" role="status" data-testid="s06-venue-note">
                      Net equity is unavailable for one or more accounts. Open Positions to check prices, fees and pending trades.
                    </p>
                  )}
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
                </div>
              </Group>
            ) : null}
          </>
        )}
        </div>
      </div>
      <ReceiveSheet open={!!receiving && canReceive} onClose={() => setReceiving(null)} vaults={vaults}
        initial={receiving?.index ?? null} />
      <HoldingSheet open={!!detail?.open && !!held} row={held?.rows.find((row) => row.key === detail?.mint)}
        onClose={() => setDetail((v) => v && { ...v, open: false })} multisig={multisig} vaults={vaults}
        canTransfer={canTransfer} sources={sources} receive={canReceive ? receiveFor : undefined} now={now} />
    </>
  );
}
