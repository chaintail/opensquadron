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
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { Button, EmptyState, KitStyles, MoneyDisplay, SectionHead, shortKey } from "@opensquadron/ui-web";
import { Link, navigate, ReadErrorText, readFailure, useIdentity, useLocation, useParams } from "../../app/index.ts";
import { useBalances, usePositions, useSquadron } from "../../data/api/index.ts";
import { Qr } from "./Qr.tsx";
import { AssetRowView, STAND_IN_ASSET, STAND_IN_VENUE, TotalRow, VenueRowView } from "./Rows.tsx";
import { ReceiveSheet } from "./Receive.tsx";
import { Segmented } from "./Segmented.tsx";
import { addressGroups, holdings, resolveSelection, vaultOptions, venueRows } from "./model.ts";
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

const BOOK_KEY = "opensquadron.squadrons.v1";

/** The name this device gave the squadron (S03's book), falling back to its short key. */
function squadronTitle(multisig: string): string {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage.getItem(BOOK_KEY) : null;
    const names = raw ? (JSON.parse(raw) as { names?: Record<string, unknown> }).names : undefined;
    const name = names?.[multisig];
    if (typeof name === "string" && name.trim()) return name.trim();
  } catch {
    // storage unavailable
  }
  return multisig ? shortKey(multisig) : "";
}

const STAND_IN_VAULTS: VaultOption[] = [
  { index: 0, address: "", label: "Vault 0" },
  { index: 1, address: "", label: "Vault 1" },
];

function ErrorLine({ onRetry, error, retrying = false }: { onRetry: () => void; error?: unknown; retrying?: boolean }) {
  return (
    <div className="s06-state s06-state--error" role="alert" data-testid="s06-error">
      <p className="os-t-body"><ReadErrorText error={error} retrying={retrying} fallback="Could not read balances from either endpoint." /></p>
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

function InlineReceiveCard({ vault, skeleton }: { vault: VaultOption | null; skeleton?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(t);
  }, [copied]);
  const copy = () => {
    if (!vault) return;
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard) return;
    clipboard.writeText(vault.address).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  if (skeleton || !vault) {
    return (
      <div className="os-card s06-inline-rx is-skeleton" aria-hidden="true">
        <div className="s06-inline-rx__top">
          <div className="s06-inline-rx__qr-skel" />
          <div className="s06-inline-rx__meta">
            <span className="s06-inline-rx__title os-t-label">Receive to Vault 0</span>
            <span className="s06-inline-rx__addr os-t-mono">1111 1111 1111 1111</span>
          </div>
        </div>
        <Button tone="secondary" small wide disabled tabIndex={-1}>
          Copy address
        </Button>
      </div>
    );
  }
  return (
    <div className="os-card s06-inline-rx">
      <div className="s06-inline-rx__top">
        <div className="s06-inline-rx__qr">
          <Qr text={vault.address} label={`${vault.label} address`} />
        </div>
        <div className="s06-inline-rx__meta">
          <p className="s06-inline-rx__title os-t-label">Receive to {vault.label}</p>
          <p className="s06-inline-rx__addr os-t-mono">
            {addressGroups(vault.address).map((g, i) => (
              <span key={i} className="s06-address__group">
                {g}
              </span>
            ))}
          </p>
        </div>
      </div>
      <Button tone="secondary" small wide glyph={copied ? "check" : "copy"} onClick={copy} aria-live="polite">
        {copied ? "Copied" : "Copy address"}
      </Button>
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
  const squadronFailure = readFailure(squadron);
  const balancesFailure = readFailure(balances);
  const shownFailure = squadronFailure.failed ? squadronFailure : balancesFailure;
  const positionsFailure = readFailure(positions);
  // A rate-limited first read waiting for its automatic retry shows the wait instead of the skeleton.
  const failed = (!loading || shownFailure.retrying) && (squadronFailure.failed || balancesFailure.failed) && !(squadron.data && balances.data);
  const refetchFailed = !loading && !failed && (squadronFailure.failed || balancesFailure.failed);
  const retry = () => {
    void squadron.refetch();
    void balances.refetch();
    void positions.refetch();
  };

  const segments = [{ value: "all", label: "All vaults" }, ...vaults.map((v) => ({ value: String(v.index), label: v.label }))];
  const receiveFrom = selection === "all" ? (vaults[0]?.index ?? 0) : selection;
  const activeVault = vaults.find((v) => v.index === receiveFrom) ?? vaults[0] ?? null;
  const ready = !loading && !failed && squadron.data !== undefined;
  const watchOnly = identity.mode === "watch";
  const squadronLabel = squadronTitle(multisig);
  const contextLabel = selection === "all" ? "In all vaults" : `In ${activeVault?.label ?? `Vault\u00a0${receiveFrom}`}`;
  const totalValue = held?.total ?? "0";
  const totalBox = useRef<HTMLDivElement>(null);
  useFit(totalBox, ".os-display", `${totalValue}:${selection}`);

  return (
    <>
      <KitStyles />
      <div className="s06" data-testid="s06" aria-busy={loading || undefined}>
        <div className="s06-page">
        <header className="s06-head">
          <h1 className="s06-title os-t-page-title">Assets</h1>
          <p className={loading ? "s06-sub os-t-body-small os-muted is-skeleton" : "s06-sub os-t-body-small os-muted"}>
            <span>{squadronLabel || "Squadron"}</span>
          </p>
        </header>

        <Segmented
          label="Vault"
          testId="s06-vault-select"
          segments={ready ? segments : STAND_IN_VAULTS.map((v) => ({ value: String(v.index), label: v.label }))}
          value={ready ? (selection === "all" ? "all" : String(selection)) : "0"}
          onChange={select}
          disabled={!ready}
        />

        {failed ? null : (
          <div className="s06-hero">
            <div className="s06-hero__main">
              <p className={loading ? "s06-context os-t-placard is-skeleton" : "s06-context os-t-placard"} data-testid="s06-vault-context">
                <span>{contextLabel}</span>
              </p>
              <div className={loading ? "s06-hero__total is-skeleton" : "s06-hero__total"} ref={totalBox}>
                <MoneyDisplay value={totalValue} rounding="halfEven" testId="s06-vault-total" />
              </div>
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
            </div>
            {loading || activeVault ? (
              <div className="s06-hero__qr">
                <InlineReceiveCard vault={activeVault} skeleton={loading} />
              </div>
            ) : null}
          </div>
        )}

        {failed ? (
          <ErrorLine onRetry={retry} error={shownFailure.error} retrying={shownFailure.retrying} />
        ) : loading || !held ? (
          <>
            <Group title="In vaults" id="s06-in-vaults-head">
              <div className="os-card s06-surface s06-surface--assets">
                <AssetColHead />
                <ul className="s06-list" data-testid="s06-loading">
                  {[0, 1, 2].map((i) => (
                    <AssetRowView key={i} row={STAND_IN_ASSET} now={now} skeleton />
                  ))}
                </ul>
              </div>
            </Group>
            <Group title="At venues" id="s06-at-venues-head">
              <div className="os-card s06-surface s06-surface--venues">
                <ul className="s06-vlist">
                  <VenueRowView row={STAND_IN_VENUE} href="" testId="" skeleton />
                </ul>
              </div>
            </Group>
          </>
        ) : (
          <>
            {refetchFailed ? <ErrorLine onRetry={retry} error={shownFailure.error} retrying={shownFailure.retrying} /> : null}
            {held.rows.length === 0 ? (
              <div className="os-card s06-empty-card">
                <EmptyState
                  title="This vault is empty"
                  testId="s06-empty"
                  action={
                    <Button tone="primary" small onClick={() => setReceiving(true)} testId="s06-empty-receive">
                      Receive
                    </Button>
                  }
                >
                  Receive assets with the vault address.
                </EmptyState>
              </div>
            ) : (
              <Group title="In vaults" count={held.rows.length} id="s06-in-vaults-head">
                <div className="os-card s06-surface s06-surface--assets">
                  <AssetColHead />
                  <ul className="s06-list" data-testid="s06-in-vaults">
                    {held.rows.map((row) => (
                      <AssetRowView key={row.key} row={row} now={now} />
                    ))}
                    <TotalRow text={held.totalText} testId="s06-in-vaults-total" />
                  </ul>
                </div>
              </Group>
            )}
            {positionsFailure.failed ? (
              <Group title="At venues" id="s06-at-venues-head">
                <ErrorLine onRetry={retry} error={positionsFailure.error} retrying={positionsFailure.retrying} />
              </Group>
            ) : venues && venues.rows.length > 0 ? (
              <Group title="At venues" count={venues.rows.length} id="s06-at-venues-head">
                <div className="os-card s06-surface s06-surface--venues">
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
      {ready && vaults.length > 0 ? <ReceiveSheet open={receiving} onClose={() => setReceiving(false)} vaults={vaults} initial={receiveFrom} /> : null}
    </>
  );
}
