/**
 * The Proof page: every transaction signature the repository's proof files record, each with an
 * explorer link. The page reads `proof/cut1/*.json` (see source.ts) and shows exactly what is in
 * them. With no files it says so and shows no entries.
 */
import { useQuery } from "@tanstack/react-query";
import { Button, Glyph, KeyText, KitStyles, SectionHead, ToneTag } from "@opensquadron/ui-web";
import { Link, explorerUrl, useSettings } from "../../app/index.ts";
import { groupTitle } from "./extract.ts";
import type { ProofFile, ProofSignature } from "./extract.ts";
import { proofQuery } from "./source.ts";
import "./proof.css";

/** The programs the proof files name most often, by their public ids. */
const PROGRAMS: Record<string, string> = {
  SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf: "Squads",
  PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu: "Jupiter Perps",
};

const VENUES: Record<string, string> = { jupiter: "Jupiter Perps", percolator: "Percolator", phoenix: "Phoenix" };

function venueName(venue: string): string {
  return VENUES[venue] ?? venue;
}

function programName(id: string): string | undefined {
  return PROGRAMS[id];
}

export function signatureCount(files: readonly ProofFile[]): number {
  return files.reduce((n, f) => n + f.signatures.length, 0);
}

function Row({ item, href, index }: { item: ProofSignature; href: string; index: number }) {
  const refused = item.expectedError !== null;
  const program = item.programId ? programName(item.programId) : undefined;
  return (
    <li className="pf-row" data-testid={`proof-row-${index}`}>
      <div className="pf-row__what">
        <span className="os-t-heading">{item.label}</span>
        <span className="pf-row__tags">
          {item.venue ? <span className="os-t-placard text-text-secondary">{venueName(item.venue)}</span> : null}
          {program && program !== (item.venue ? venueName(item.venue) : undefined) ? <span className="os-t-placard text-text-secondary">{program}</span> : null}
          {refused ? (
            <ToneTag tone="review" glyph="bang" testId={`proof-refused-${index}`}>
              Refused{item.expectedErrorName ? ` ${item.expectedErrorName}` : ""}
            </ToneTag>
          ) : null}
        </span>
      </div>
      <div className="pf-row__keys">
        <span className="pf-row__key">
          <span className="os-t-placard text-text-muted">Signature</span>
          <KeyText value={item.signature} testId={`proof-signature-${index}`} />
        </span>
        {item.signer ? (
          <span className="pf-row__key">
            <span className="os-t-placard text-text-muted">Signer</span>
            <KeyText value={item.signer} />
          </span>
        ) : null}
      </div>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="os-btn os-btn--secondary os-btn--small pf-row__go"
        aria-label={`Open ${item.label} in the explorer`}
        data-testid={`proof-explorer-${index}`}
      >
        Explorer
        <Glyph name="right" />
      </a>
    </li>
  );
}

function Group({ file, link, offset }: { file: ProofFile; link: (signature: string) => string; offset: number }) {
  const id = `proof-${file.stem}`;
  return (
    <section aria-labelledby={id} data-testid={`proof-file-${file.stem}`}>
      <SectionHead
        title={groupTitle(file.stem)}
        id={id}
        action={
          <span className="flex items-center gap-3">
            <span className="os-t-mono-small text-text-muted">{count(file.signatures.length)}</span>
            {file.squadron ? (
              <Link to={`/s/${file.squadron}`} className="os-btn os-btn--secondary os-btn--small" data-testid={`proof-open-${file.stem}`}>
                Open squadron
                <Glyph name="right" />
              </Link>
            ) : null}
          </span>
        }
      />
      <ul className="pf-list os-card">
        {file.signatures.map((s, i) => (
          <Row key={s.pointer} item={s} href={link(s.signature)} index={offset + i} />
        ))}
      </ul>
    </section>
  );
}

function count(n: number): string {
  return `${n} ${n === 1 ? "signature" : "signatures"}`;
}

const STAND_IN: ProofSignature[] = [
  { signature: "1".repeat(1) + "A".repeat(87), programId: "A".repeat(43), signer: "A".repeat(43), expectedError: null, label: "Create hedge proposal", venue: "jupiter", file: "", pointer: "/0" },
  { signature: "1".repeat(1) + "A".repeat(87), programId: "A".repeat(43), signer: "A".repeat(43), expectedError: null, label: "Approve", venue: "jupiter", file: "", pointer: "/1" },
  { signature: "1".repeat(1) + "A".repeat(87), programId: "A".repeat(43), signer: "A".repeat(43), expectedError: null, label: "Execute", venue: "jupiter", file: "", pointer: "/2" },
];

function Skeleton() {
  return (
    <div className="pf-skel flex flex-col" aria-busy data-testid="proof-loading">
      <Group file={{ stem: "live", signatures: STAND_IN }} link={() => "#"} offset={0} />
    </div>
  );
}

export function Proof() {
  const { settings } = useSettings();
  const files = useQuery(proofQuery);
  // The recorded transactions are on mainnet whatever network the reader browses: only the explorer follows the setting.
  const link = (signature: string) => explorerUrl({ ...settings, network: "mainnet-beta" }, "tx", signature);

  let body;
  if (files.isPending) {
    body = <Skeleton />;
  } else if (files.isError) {
    body = (
      <div className="pf-note pf-note--stop" role="alert" data-testid="proof-error">
        <p className="os-t-body">Could not read the proof files.</p>
        <Button small tone="secondary" onClick={() => void files.refetch()} testId="proof-retry">
          Try again
        </Button>
      </div>
    );
  } else if (signatureCount(files.data) === 0) {
    body = (
      <div className="pf-note" data-testid="proof-empty">
        <p className="os-t-label">No signatures yet</p>
        <p className="os-t-body text-text-secondary">Every transaction the squadron signs is listed here, with its explorer link.</p>
        <Link to="/" className="os-btn os-btn--secondary os-btn--small">
          Open the squadron
          <Glyph name="right" />
        </Link>
      </div>
    );
  } else {
    let offset = 0;
    body = (
      <div className="flex flex-col gap-[var(--layout-section-gap-phone)] xl:gap-[var(--layout-section-gap-desktop)]">
        {files.data.map((file) => {
          const start = offset;
          offset += file.signatures.length;
          return <Group key={file.stem} file={file} link={link} offset={start} />;
        })}
      </div>
    );
  }

  return (
    <>
      <KitStyles />
      <div className="pf-bridge mx-auto flex w-full max-w-[var(--layout-detail-max)] flex-col gap-[var(--layout-section-gap-phone)] xl:gap-[var(--layout-section-gap-desktop)]" data-testid="proof">
        <header className="flex flex-col gap-2">
          <h1 className="os-t-title m-0">Proof</h1>
          <p className="os-t-body m-0 text-text-secondary">
            Each signature is recorded in the repository. <code className="os-t-mono">npm run verify</code> checks it against the chain.
          </p>
        </header>
        {body}
      </div>
    </>
  );
}
