import { Button, Glyph, ToneTag, shortKey } from "@opensquadron/ui-web";
import type { UnixMs } from "@opensquadron/contracts";
import { Link } from "../../app/index.ts";
import type { ActivityRow } from "./model.ts";
import { ActionDetails } from "./ActionDetails.tsx";
import { W } from "./words.ts";

/** Time of day in the reader's zone, "14:02". The day sits in the header above the row. */
export function timeOfDay(at: UnixMs): string {
  const f = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return f.format(new Date(at));
}

/** A stand-in row keeps the height of a real one, so nothing moves when data arrives. */
export const STAND_IN_ROW: ActivityRow = {
  index: "0",
  at: 0,
  kind: "send",
  title: "Send 0.00 USDC to 0000…0000",
  vaultIndex: 0,
  vaultLabel: "Operations",
  counterparty: "Counterparty",
  asset: "USDC",
  mint: "USDC",
  amount: "0",
  amountText: "0.00 USDC",
  usd: "0",
  usdText: "$0.00",
  priceAt: 0,
  fillSignature: "0000000000000000000000000000000000000000000000000000000000000000",
  keeper: false,
  label: "",
};

export function ActivityRowView({
  row,
  multisig,
  explorer,
  onLabel,
  skeleton,
}: {
  row: ActivityRow;
  multisig: string;
  explorer: (kind: "tx" | "address", value: string) => string;
  onLabel: (row: ActivityRow) => void;
  skeleton?: boolean;
}) {
  const id = `s15-row-${row.index}`;
  const t = (suffix: string) => (skeleton ? undefined : `${id}-${suffix}`);
  return (
    <li className={skeleton ? "s15-row is-skeleton" : "s15-row"} data-testid={skeleton ? undefined : id} aria-hidden={skeleton ? true : undefined}>
      {skeleton ? (
        <span className="s15-row__title os-t-heading">{row.title}</span>
      ) : (
        <Link to={`/s/${encodeURIComponent(multisig)}/proposals/${encodeURIComponent(row.index)}`} className="s15-row__title os-t-heading" data-testid={t("title")}>
          {row.title}
        </Link>
      )}
      <span className="s15-row__amount os-t-body">
        {row.kind === "batch" ? (
          <span className="os-t-caption" data-testid={t("amount")}>See items</span>
        ) : row.actionDetails && row.amount === null ? (
          <span className="os-t-caption" data-testid={t("amount")}>See details</span>
        ) : (
          <span data-testid={t("amount")} role={row.amountText === null ? "img" : undefined} aria-label={row.amountText === null ? W.noAmount : undefined}>
            {row.amountText ?? "—"}
          </span>
        )}
        {row.repeatedDestination ? <span className="s15-row__basis os-t-caption">Repeated destination</span> : null}
        {row.amountText && (row.kind === "hedge" || row.kind === "swap") ? (
          <span className="s15-row__basis os-t-caption" data-testid={t("basis")}>{row.kind === "hedge" ? "Collateral" : "Sold"}</span>
        ) : null}
      </span>
      <span className="s15-row__who os-t-caption">
        <span className="s15-row__cp" data-testid={t("who")}>{row.counterparty}</span>
        {row.vaultLabel ? <span className="s15-row__vault">{row.vaultLabel}</span> : null}
      </span>
      <time className="s15-row__time os-t-mono-small" dateTime={new Date(row.at).toISOString()} data-testid={t("time")}>
        {timeOfDay(row.at)}
      </time>
      <div className="s15-row__foot">
        {row.amountText === null ? (
          <span className="s15-row__usd" />
        ) : (
          <span className="s15-row__usd os-t-caption" data-testid={t("usd")} role="img" aria-label={row.usdText === null ? W.noUsd : `${W.usdThen} ${row.usdText}`}>
            <Glyph name="clock" />
            <span>{row.usdText ?? "—"}</span>
          </span>
        )}
        {row.fillSignature ? (
          skeleton ? (
            <span className="s15-row__sig os-t-mono-small">{shortKey(row.fillSignature)}</span>
          ) : (
            <a className="s15-row__sig os-t-mono-small" href={explorer("tx", row.fillSignature)} target="_blank" rel="noreferrer" title={row.fillSignature} data-testid={t("signature")}>
              {`${W.fill} ${shortKey(row.fillSignature)}`}
            </a>
          )
        ) : (
          <span className="s15-row__sig" />
        )}
        <span className="s15-row__label">
          <button
            type="button"
            className={row.label ? "s15-labelbtn has-label os-t-caption" : "s15-labelbtn os-t-caption"}
            onClick={() => onLabel(row)}
            data-testid={t("label")}
            aria-label={row.label ? `${W.editLabel} ${row.label}` : `${W.addLabel} ${row.index}`}
            tabIndex={skeleton ? -1 : undefined}
          >
            <span>{row.label || W.addLabel}</span>
          </button>
        </span>
      </div>
      {row.actionDetails && <ActionDetails entries={row.actionDetails} index={row.index} />}
    </li>
  );
}

export function RentRowView({
  index,
  name,
  status,
  reclaimed,
  onReclaim,
  skeleton,
  canSign,
}: {
  index: string;
  name: string;
  status: string;
  reclaimed: boolean;
  onReclaim?: (button: HTMLButtonElement) => void;
  skeleton?: boolean;
  canSign: boolean;
}) {
  return (
    <li className={skeleton ? "s15-rentrow is-skeleton" : "s15-rentrow"} data-testid={skeleton ? undefined : `s15-rent-${index}`} aria-hidden={skeleton ? true : undefined}>
      <span className="s15-rentrow__title os-t-body">
        <span className="s15-rentrow__idx os-t-mono-small">{`#${index}`}</span>
        <span className="s15-rentrow__name">{name}</span>
      </span>
      <span className="s15-rentrow__status os-t-caption">{status}</span>
      <span className="s15-rentrow__act">
        {reclaimed ? (
          <ToneTag tone="pass" testId={`s15-rent-${index}-done`}>
            {W.reclaimed}
          </ToneTag>
        ) : canSign || skeleton ? (
          <Button small onClick={event => onReclaim?.(event.currentTarget)} testId={skeleton ? undefined : `s15-reclaim-${index}`} aria-label={W.rentFor(index)} tabIndex={skeleton ? -1 : undefined}>
            {W.reclaim}
          </Button>
        ) : null}
      </span>
    </li>
  );
}
