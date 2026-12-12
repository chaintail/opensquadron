import { Sheet, SourceChip } from "@opensquadron/ui-web";
import { Link } from "../../app/index.ts";
import { routes } from "../../app/discover.ts";
import { actionUrl, FRESH_MS } from "./model.ts";
import type { AssetRow, VaultOption } from "./model.ts";
import { useDialogCleanup } from "./Receive.tsx";

export function TransferLinks({ multisig, vault, row, detail = false }: {
  multisig: string; vault: VaultOption; row: AssetRow; detail?: boolean;
}) {
  if (row.sources.find((source) => source.index === vault.index)?.accounts !== 1) return null;
  return (
    <>
      {(["send", "swap"] as const).map((action) => {
        if (!routes.some((r) => r.path === `/s/:multisig/${action}`)) return null;
        const verb = action === "send" ? "Send" : "Swap";
        return (
          <Link key={action} to={actionUrl(multisig, action, vault.index, row.key)}
            aria-label={`${verb} ${row.symbol} from ${vault.label}`}
            className="os-btn os-btn--secondary"
            data-testid={detail ? `s06-detail-${action}-${vault.index}` : `s06-${action}`}>
            {verb}
          </Link>
        );
      })}
    </>
  );
}

/** Read from the current holdings every render, including after a balance refresh or vault change. */
export function HoldingSheet({ row, open, onClose, multisig, vaults, canTransfer, now }: {
  row: AssetRow | undefined; open: boolean; onClose: () => void; multisig: string;
  vaults: readonly VaultOption[]; canTransfer: boolean; now: number;
}) {
  useDialogCleanup(open);
  return (
    <Sheet open={open} onClose={onClose} title="Holding" label="Holding details" heading={row?.symbol ?? "Holding unavailable"} testId="s06-holding">
      {row ? (
        <div className="s06-holding">
          <div className="s06-holding__balance">
            <span className="os-t-caption os-muted">Exact balance</span>
            <strong className="os-t-title" data-testid="s06-exact">{row.amount} {row.symbol}</strong>
            <div className="s06-holding__price os-t-body-small">
              {row.reading ? (
                <>
                  <span>{row.priceText} per {row.symbol}</span>
                  <SourceChip reading={row.reading} now={now} freshMs={FRESH_MS[row.reading.source]} />
                </>
              ) : <span className="os-muted">No price available</span>}
            </div>
          </div>
          {row.key === "SOL" ? <span className="os-t-body-small">Native SOL</span> : (
            <div className="s06-holding__mint">
              <span className="os-t-body-small" data-testid="s06-identity">
                {row.unknown ? "Unverified token" : `${row.name} · Built-in token list`} · {row.decimals} {row.decimals === 1 ? "decimal" : "decimals"}
              </span>
              <span className="os-t-caption os-muted">Mint address</span>
              <span className="os-t-mono-small" data-testid="s06-mint">{row.key}</span>
              {row.unknown ? <p className="s06-warning os-t-caption">The mint and precision don’t match the built-in list. Check the full address before using this token.</p> : null}
            </div>
          )}
          {row.sources.map(({ index, amount, accounts }) => {
            const vault = vaults.find((v) => v.index === index);
            if (!vault) return null;
            return (
              <div key={index} className="s06-source" data-testid={`s06-source-${index}`}>
                <div className="s06-source__name">
                  <strong className="os-t-label">{vault.label}</strong>
                  {row.sources.length > 1 ? <span className="os-t-body-small">{amount} {row.symbol}</span> : null}
                </div>
                <span className="os-t-mono-small os-muted">{vault.address}</span>
                {accounts > 1 ? (
                  <p className="s06-warning os-t-caption">Held in {accounts} token accounts. Transfers require one funded source account.</p>
                ) : canTransfer ? (
                  <div className="s06-actions"><TransferLinks multisig={multisig} vault={vault} row={row} detail /></div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </Sheet>
  );
}
