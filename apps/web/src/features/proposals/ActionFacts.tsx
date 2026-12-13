import type { DecodedAction, ProposalView } from "@opensquadron/contracts";
import { Glyph, KeyText, Tag, shortKey } from "@opensquadron/ui-web";
import { actionLines, evidenceLabel, unverifiedMints } from "./model.ts";
import type { RawInstruction, RawKey } from "./model.ts";
import { FLAG_TITLES, W } from "./words.ts";

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function Flags({ p, scope = "s10" }: { p: Pick<ProposalView, "flags">; scope?: string }) {
  if (p.flags.length === 0) return null;
  return (
    <div className="pd-sec os-card pd-rows" data-testid={scope + "-flags"}>
      {p.flags.map((f, i) => (
        <div key={`${f.code}-${i}`} className={`pd-row pd-flag pd-flag--${f.severity}`} data-testid={`${scope}-flag-${f.code}`}>
          <Glyph name={f.severity === "danger" ? "x" : f.severity === "warn" ? "bang" : "dash"} />
          <b className="os-t-label">{FLAG_TITLES[f.code]}</b>
          <Tag id={f.enforcement === "onChain" ? "onChain" : "policy"} />
          {Object.keys(f.evidence).length > 0 ? (
            <dl className="os-t-caption">
              {Object.entries(f.evidence).map(([k, v]) => (
                <div key={k} style={{ display: "contents" }}>
                  <dt>{evidenceLabel(k)}</dt>
                  <dd className={ADDRESS.test(v) ? "os-t-mono-small" : undefined}>{ADDRESS.test(v) ? shortKey(v) : v}</dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function ActionLines({ p, a }: { p: Pick<ProposalView, "actions" | "flags">; a: DecodedAction }) {
  return (
    <ul className="pd-ix__lines os-t-body">
      {unverifiedMints(a).map((mint, i) => (
        <li key={`mint-${i}`}>Unverified asset <KeyText value={mint} full /></li>
      ))}
      {a.kind === "unknown" && <li>Program <KeyText value={a.programId} full /></li>}
      {actionLines(p, a).map((l, i) => (
        <li key={i}><bdi>{l}</bdi></li>
      ))}
    </ul>
  );
}

function RawAccount({ k, full = false }: { k: RawKey; full?: boolean }) {
  return "pubkey" in k ? <KeyText value={k.pubkey} full={full} /> : <span>{W.tableEntry(k.table, k.entry)}</span>;
}

export function RawIx({ ix, full }: { ix: RawInstruction; full?: boolean }) {
  return (
    <dl className="pd-raw os-t-mono-small">
      <dt>{W.program}</dt>
      <dd>
        {"pubkey" in ix.programId ? <KeyText value={ix.programId.pubkey} full /> : <RawAccount k={ix.programId} />}
      </dd>
      <dt>{W.accounts}</dt>
      <dd>
        <ol>
          {ix.keys.map((k, i) => (
            <li key={`${"pubkey" in k ? k.pubkey : `${k.table}-${k.entry}`}-${i}`}>
              <span>{i}</span>
              <RawAccount k={k} full={!!full} />
              {k.isSigner ? <span>{W.signer}</span> : null}
              {k.isWritable ? <span>{W.writable}</span> : null}
            </li>
          ))}
        </ol>
      </dd>
      <dt>{W.data}</dt>
      <dd>
        <p className="pd-well os-t-mono">{ix.dataHex}</p>
      </dd>
    </dl>
  );
}
