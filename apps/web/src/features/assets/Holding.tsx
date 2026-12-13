import { Button, rawToExact, Sheet, SourceChip } from "@opensquadron/ui-web";
import { Link, useSettings } from "../../app/index.ts";
import { routes } from "../../app/discover.ts";
import { sourceNote, type AccountGroup } from "../send/index.ts";
import { actionUrl, FRESH_MS, swapProblem } from "./model.ts";
import type { AssetRow, VaultOption } from "./model.ts";
import { useDialogCleanup } from "./Receive.tsx";

export function TransferLinks({ multisig, vault, row, group, detail = false }: {
  multisig: string; vault: VaultOption; row: AssetRow; group: AccountGroup | undefined; detail?: boolean;
}) {
  const { settings } = useSettings();
  if (!group?.available || group.available.owner !== vault.address || group.index !== vault.index ||
      group.asset.mint !== row.key || group.asset.decimals !== row.decimals) return null;
  // The generic Send button asks the member to choose a source. Swap supports only the
  // verified associated account, which is pinned from either entry point.
  const source = group.available.tokenAccount?.address;
  const pin = source ? { source, network: settings.network } : undefined;
  const limit = group.accounts > 1 ? rawToExact(group.available.amount, row.decimals) : null;
  return (
    <>
      {(["send", "swap"] as const).map((action) => {
        if (action === "swap" && swapProblem(group, vault, settings.network)) return null;
        if (!routes.some((r) => r.path === `/s/:multisig/${action}`)) return null;
        const verb = action === "send" ? "Send" : "Swap";
        const explicit = action === "swap" || detail || group.accounts === 1;
        return (
          <Link key={action} to={actionUrl(multisig, action, vault.index, row.key, explicit ? pin : undefined)}
            aria-label={action === "swap" && limit
              ? `Swap up to ${limit} ${row.symbol} from the associated account in ${vault.label}`
              : `${verb} ${row.symbol} from ${vault.label}`}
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
export function HoldingSheet({ row, open, onClose, multisig, vaults, canTransfer, sources, receive, now }: {
  row: AssetRow | undefined; open: boolean; onClose: () => void; multisig: string;
  vaults: readonly VaultOption[]; canTransfer: boolean; now: number;
  sources: (index: number, mint: string) => AccountGroup | undefined;
  receive: ((index: number) => void) | undefined;
}) {
  useDialogCleanup(open);
  const { settings } = useSettings();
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
            const group = sources(index, row.key);
            const address = group?.associated?.tokenAccount?.address;
            const note = group ? sourceNote(group, row.symbol) : "";
            const unavailable = canTransfer && group?.available && swapProblem(group, vault, settings.network);
            return (
              <div key={index} className="s06-source" data-testid={`s06-source-${index}`}>
                <div className="s06-source__name">
                  <strong className="os-t-label">{vault.label}</strong>
                  {row.sources.length > 1 ? <span className="os-t-body-small">{amount} {row.symbol}</span> : null}
                </div>
                <span className="os-t-mono-small os-muted">{vault.address}</span>
                {note ? <p className={group?.problem ? "s06-warning os-t-caption" : "os-t-body-small"} data-testid={`s06-account-note-${index}`}>
                  {accounts > 1 && group?.problem === "unverified" ? `Held in ${accounts} token accounts. Refresh to verify the associated account.` : note}
                </p> : null}
                {address && <>
                  <span className="os-t-caption os-muted">Associated token account</span>
                  <span className="os-t-mono-small" data-testid={`s06-associated-${index}`}>{address}</span>
                </>}
                {unavailable && <p className="os-t-caption os-muted" data-testid={`s06-swap-note-${index}`}>{unavailable}</p>}
                {canTransfer && group?.available ? (
                  <div className="s06-actions"><TransferLinks multisig={multisig} vault={vault} row={row} group={group} detail /></div>
                ) : receive && (group?.problem === "empty" || group?.problem === "separate") ? (
                  <Button small onClick={() => receive(index)} testId={`s06-fund-${index}`}>Receive</Button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </Sheet>
  );
}
