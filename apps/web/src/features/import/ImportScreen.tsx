/**
 * S14 Import transaction: paste a transaction from an app, read what it does, and wrap it as a
 * proposal. Data arrives through the hooks of src/data/api; the chain half is plan.ts.
 */
import { useEffect, useId, useMemo, useState } from "react";
import { useBalances, useSquadron } from "../../data/api/index.ts";
import { isAddress, navigate, ReadErrorText, useIdentity, useParams } from "../../app/index.ts";
import { Button, Glyph, IconButton, KitStyles, NBSP, Tag, ToneTag, keepUnits, shortKey } from "@opensquadron/ui-web";
import { describe } from "@opensquadron/decode";
import "./import.css";
import { useChain } from "../send/chain.ts";
import { networkFee, PROPOSAL_RENT } from "../send/model.ts";
import { FLAG_TITLES } from "../proposals/words.ts";
import { ImportSheet } from "./ImportSheet.tsx";
import { readPasted } from "./parse.ts";
import { analyse, ImportStop, PACKET_DATA_SIZE } from "./plan.ts";
import type { Analysis, ImportInput, PendingImport } from "./plan.ts";
import { useImportChecks } from "./useImport.ts";
import { STATES, WORDS } from "./words.ts";

const VAULT_INDEX = 0;
const count = (n: number) => n.toLocaleString("en-US");
const bytes = (n: number) => `${count(n)}${NBSP}bytes`;

/** A bar the size of the value it stands for, so nothing moves when data arrives. */
function Skel({ wide }: { wide?: boolean }) {
  return <span className={wide ? "im-skel im-skel--wide" : "im-skel"} aria-hidden />;
}

type Synced = { kind: "empty" } | { kind: "bad" } | { kind: "stopped"; stop: ImportStop } | { kind: "ok"; analysis: Analysis; format: "base58" | "base64"; size: number };

function reasonText(check: { reason?: string; error?: string }): string {
  return check.reason === "insufficientFunds" ? STATES.noFunds : STATES.refused;
}

export function ImportScreen() {
  const { multisig = "" } = useParams();
  const { identity } = useIdentity();
  const squadron = useSquadron({ multisig });
  const balances = useBalances({ multisig, vaultIndex: VAULT_INDEX }, { enabled: import.meta.env.DEV });
  const key = identity.mode === "wallet" ? identity.key : null;

  const [text, setText] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [signing, setSigning] = useState<null | { approve: boolean }>(null);
  const [pending, setPending] = useState<PendingImport | null>(null);
  const textId = useId();
  useEffect(() => {
    setPending(null);
  }, [multisig, key]);

  const members = squadron.data?.members ?? [];
  const me = members.find((m) => m.key === key);
  const mayPropose = me?.initiate === true;
  const chain = useChain({ multisig, snapshot: squadron.data, balances: balances.data, key });
  const rpc = chain.status === "ready" ? chain.rpc : null;
  const broadcast = chain.status === "ready" ? chain.broadcast : undefined;
  // A development build reads a local chain once a wallet is connected; until then the vault is not known.
  const waitingChain = import.meta.env.DEV && key !== null && chain.status === "pending";

  // ---- what the pasted text is, decoded without any network ----
  const pasted = useMemo(() => readPasted(text), [text]);
  const signingMultisig = chain.status === "ready" ? chain.multisig : multisig;
  const synced = useMemo<Synced>(() => {
    if (pasted.kind === "empty" || waitingChain) return { kind: "empty" };
    if (pasted.kind === "bad") return { kind: "bad" };
    try {
      return { kind: "ok", analysis: analyse(pasted.message, signingMultisig, VAULT_INDEX), format: pasted.format, size: pasted.bytes.length };
    } catch (error) {
      if (error instanceof ImportStop) return { kind: "stopped", stop: error };
      throw error;
    }
  }, [pasted, signingMultisig, waitingChain]);
  const analysis = synced.kind === "ok" ? synced.analysis : null;

  const input: ImportInput | null =
    analysis !== null && key !== null && mayPropose && chain.status === "ready" ? { multisig: chain.multisig, vaultIndex: VAULT_INDEX, creator: key } : null;
  const { checked, again } = useImportChecks(rpc, input, analysis);

  // ---- state of the data ----
  const loading = squadron.isPending || (import.meta.env.DEV && balances.isPending) || waitingChain;
  const failed = (squadron.isError && !squadron.data) || (import.meta.env.DEV && balances.isError && !balances.data);
  const refreshFailed = !failed && (squadron.isRefetchError || balances.isRefetchError);
  const inert = loading || failed;
  const retry = () => {
    void squadron.refetch();
    if (import.meta.env.DEV) void balances.refetch();
  };

  // ---- what the checks say ----
  const check = checked.state === "done" ? checked.check : null;
  const contradicted = check?.verdict === "contradicted";
  const simFailed = check?.verdict === "unconfirmed" && check.error !== undefined;
  const simulated = check !== null && !contradicted && !simFailed;
  const measured = check?.verdict === "confirmed";
  const proposalBytes = checked.state === "done" ? checked.proposalBytes : undefined;
  const tooLarge = checked.state === "done" && checked.proposalBytes === null;

  const tag =
    checked.state === "running" ? (
      <ToneTag tone="muted" glyph={null} testId="s14-sim-tag">{STATES.simulating}</ToneTag>
    ) : simulated ? (
      <span data-testid="s14-sim-tag"><Tag id="simulatedAsVault" /></span>
    ) : contradicted ? (
      <span data-testid="s14-sim-tag"><Tag id="contradicted" /></span>
    ) : (
      <span data-testid="s14-sim-tag"><Tag id="notSimulated" /></span>
    );
  const canAgain = input !== null && checked.state !== "running" && !simulated && checked.state !== "stopped";

  const stop: string | null =
    identity.mode === "watch" ? `${STATES.watchOnly} ${STATES.watchOnlyFix}`
    : identity.mode === "none" ? STATES.walletNeeded
    : !mayPropose && !loading && !failed ? STATES.noPermission
    : chain.status === "needsPair" ? STATES.needSecondEndpoint
    : checked.state === "stopped" ? (checked.reason === "endpoints" ? STATES.endpointsDisagree : checked.message)
    : contradicted ? STATES.contradictedFix
    : null;

  const ready = simulated && input !== null && checked.state === "done" && !tooLarge && !inert;
  const walletName = identity.mode === "wallet" ? identity.walletName : "";
  const holdsToApprove = me?.vote === true;

  useEffect(() => {
    if (!menuOpen) return undefined;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      // A press on the button or the item belongs to their own click; only a press elsewhere closes.
      if (e.target instanceof Element && e.target.closest(".im-menuwrap")) return;
      setMenuOpen(false);
    };
    const t = setTimeout(() => document.addEventListener("pointerdown", close), 0);
    document.addEventListener("keydown", close);
    return () => {
      clearTimeout(t);
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [menuOpen]);

  const paste = async () => {
    try {
      setText((await navigator.clipboard.readText()).trim());
    } catch {
      // The browser refused clipboard access; the field stays as it was.
    }
  };
  const back = () => {
    if (window.history.length > 1) window.history.back();
    else navigate(`/s/${encodeURIComponent(multisig)}/proposals`);
  };

  const fee = `${networkFee()}${NBSP}SOL`;
  const rent = `${PROPOSAL_RENT}${NBSP}SOL`;
  const limit = count(PACKET_DATA_SIZE);
  const problem =
    synced.kind === "bad" ? { title: STATES.notTransaction, fix: STATES.notTransactionFix }
    : synced.kind === "stopped" ? stopWords(synced.stop)
    : tooLarge ? { title: STATES.tooLarge, fix: STATES.tooLargeFix }
    : null;

  return (
    <div className="im" data-testid="s14" data-state={loading ? "loading" : failed ? "error" : synced.kind === "empty" ? "empty" : "ready"}>
      <KitStyles />
      <header className="im-head">
        <IconButton glyph="back" label={STATES.back} onClick={back} className="im-back" />
        <h1 className="os-t-title im-title">{WORDS.title}</h1>
      </header>

      {failed ? (
        <div className="im-note im-note--stop" role="alert" data-testid="s14-error">
          <p className="os-t-label">{STATES.loadFailed}</p>
          <p className="os-t-caption"><ReadErrorText error={squadron.error ?? balances.error} fallback={STATES.loadFailedFix} /></p>
          <Button small onClick={retry} testId="s14-retry">{STATES.tryAgain}</Button>
        </div>
      ) : null}
      {refreshFailed ? (
        <div className="im-note im-note--review" role="status" data-testid="s14-stale">
          <p className="os-t-label">{STATES.refreshFailed}</p>
          <Button small onClick={retry}>{STATES.tryAgain}</Button>
        </div>
      ) : null}

      <div className="im-cols">
        <section className="im-form os-card" aria-label={WORDS.title} aria-busy={loading}>
          <div className="im-field">
            <label className="os-t-placard im-label" htmlFor={textId}>{WORDS.transaction}</label>
            <div className={`im-box${problem && synced.kind === "bad" ? " has-error" : ""}`}>
              <textarea
                id={textId}
                className="im-paste os-t-mono-small"
                data-testid="s14-text"
                rows={5}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                placeholder={WORDS.placeholder}
                value={text}
                disabled={inert}
                aria-invalid={synced.kind === "bad" ? true : undefined}
                onChange={(e) => setText(e.target.value)}
              />
            </div>
            <div className="im-fieldfoot">
              <p className="im-format os-t-mono-small" data-testid="s14-format">
                {synced.kind === "ok" ? `${synced.format === "base58" ? "Base58" : "Base64"}${NBSP}${bytes(synced.size)}` : NBSP}
              </p>
              <div className="im-tools">
                <Button small disabled={inert} onClick={() => void paste()} testId="s14-paste">{WORDS.paste}</Button>
                <Button small disabled={inert || text === ""} onClick={() => setText("")} testId="s14-clear">{WORDS.clear}</Button>
              </div>
            </div>
          </div>

          {problem ? (
            <div className="im-note im-note--stop" role="alert" data-testid="s14-problem">
              <p className="os-t-label">{problem.title}</p>
              <p className="os-t-caption">{problem.fix}</p>
              {"key" in problem && problem.key ? <p className="os-t-mono-small im-raw" data-testid="s14-problem-key">{problem.key}</p> : null}
            </div>
          ) : null}

          {synced.kind === "empty" ? (
            <div className="im-empty" role="status" data-testid="s14-empty">
              <Glyph name="down" />
              <div>
                <p className="os-t-label">{STATES.emptyTitle}</p>
                <p className="os-t-caption">{STATES.emptyFix}</p>
              </div>
            </div>
          ) : null}

          {synced.kind === "ok" ? (
            <div className="im-does" data-testid="s14-does">
              <h2 className="os-t-placard im-label">{WORDS.whatItDoes}</h2>
              <ol className="im-actions">
                {synced.analysis.actions.map((a, i) => {
                  const d = describe(a);
                  return (
                    <li key={i} className={`im-action${a.kind === "unknown" ? " im-action--unknown" : ""}`} data-testid="s14-action">
                      <span className="im-n os-t-mono-small" aria-hidden>{i + 1}</span>
                      <div className="im-actionbody">
                        <b className="os-t-label">{keepUnits(d.title)}</b>
                        <ActionLines title={d.title} lines={d.lines} />
                      </div>
                    </li>
                  );
                })}
              </ol>
              {synced.analysis.flags.map((f, i) => (
                <p key={`${f.code}-${i}`} className={`im-flag im-flag--${f.severity} os-t-label`} data-testid={`s14-flag-${f.code}`}>
                  <Glyph name={f.severity === "danger" ? "x" : "bang"} />
                  {FLAG_TITLES[f.code]}
                </p>
              ))}
              {synced.analysis.leftOut > 0 ? <p className="im-aside os-t-caption" data-testid="s14-leftout">{WORDS.leftOut(synced.analysis.leftOut)}</p> : null}
              {simulated && !measured ? <p className="im-aside os-t-caption" data-testid="s14-unmeasured">{WORDS.unmeasured}</p> : null}
              {simFailed && check ? (
                <div className="im-note im-note--stop" role="alert" data-testid="s14-simfailed">
                  <p className="os-t-label">{STATES.simulationFailed}</p>
                  <p className="os-t-caption">{reasonText(check)}</p>
                  {check.error ? <p className="os-t-mono-small im-raw">{check.error}</p> : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>

        <aside className="im-preview os-card" aria-label={WORDS.preview}>
          <h2 className="os-t-placard im-previewtitle">{WORDS.preview}</h2>
          <dl className="im-rows">
            <div className="im-row" data-testid="s14-preview-fee">
              <dt className="os-t-body">{WORDS.fee}</dt>
              <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : fee}</dd>
            </div>
            <div className="im-row" data-testid="s14-preview-rent">
              <dt className="os-t-body">{WORDS.rent}<span className="os-t-caption im-note-line">{WORDS.rentNote}</span></dt>
              <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : rent}</dd>
            </div>
            <div className="im-row" data-testid="s14-preview-pasted">
              <dt className="os-t-body">{WORDS.pasted}</dt>
              <dd className="os-t-body" data-numeric="">{loading ? <Skel /> : synced.kind === "ok" ? bytes(synced.size) : NBSP}</dd>
            </div>
            <div className="im-row" data-testid="s14-preview-size">
              <dt className="os-t-body">{WORDS.proposalSize}</dt>
              <dd className="os-t-body" data-numeric="">
                {loading ? <Skel wide /> : proposalBytes === undefined ? (checked.state === "running" ? <Skel wide /> : NBSP) : proposalBytes === null ? <span className="im-over">{`> ${limit}${NBSP}bytes`}</span> : WORDS.of(count(proposalBytes), `${limit}${NBSP}bytes`)}
              </dd>
            </div>
            <div className="im-row im-row--tag">
              <dt className="im-tagcell">{loading ? <Skel /> : tag}</dt>
              <dd>{canAgain ? <Button small onClick={again} testId="s14-simulate-again">{WORDS.simulateAgain}</Button> : null}</dd>
            </div>
          </dl>

          <div className="im-actions-dock">
            {stop !== null ? (
              <div className="os-block im-stop" role="status" data-testid="s14-stop">{stop}</div>
            ) : (
              <div className="im-split">
                <Button tone="primary" wide disabled={!ready} onClick={() => setSigning({ approve: false })} testId="s14-create">{WORDS.create}</Button>
                {holdsToApprove ? (
                  <div className="im-menuwrap">
                    <button type="button" className="os-btn os-btn--primary im-chevron" disabled={!ready} aria-label={STATES.moreOptions} aria-expanded={menuOpen} aria-haspopup="menu" onClick={() => setMenuOpen((o) => !o)} data-testid="s14-create-menu">
                      <Glyph name="down" />
                    </button>
                    {menuOpen ? (
                      <div className="im-menu" role="menu">
                        <button type="button" role="menuitem" className="im-menuitem os-t-label os-press" onClick={() => { setMenuOpen(false); setSigning({ approve: true }); }} data-testid="s14-create-approve">{WORDS.createApprove}</button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
          </div>
          <p className="im-keyline os-t-mono-small" data-testid="s14-keyline">{identity.mode === "wallet" ? WORDS.signsWith(walletName, shortKey(identity.key)) : NBSP}</p>
        </aside>
      </div>

      {signing && input && rpc && checked.state === "done" ? (
        <ImportSheet open onClose={() => setSigning(null)} rpc={rpc} broadcast={broadcast} pending={pending} onPendingChange={setPending} input={input} planned={checked.planned} alsoApprove={signing.approve} routeMultisig={multisig} />
      ) : null}
    </div>
  );
}

/**
 * The lines of the wording table under a title. A line that only repeats the title is left out, and
 * a line that ends in a key shows the whole key on its own row in the monospace role, so a person
 * can compare it character by character.
 */
function ActionLines({ title, lines }: { title: string; lines: string[] }) {
  const shown = lines.filter((l) => !title.includes(l));
  if (shown.length === 0) return null;
  return (
    <ul className="im-lines os-t-caption">
      {shown.map((line, i) => {
        const m = /^(.*?)\s*([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(line);
        const key = m?.[2];
        return key && isAddress(key) ? (
          <li key={i} className="im-keyrow">
            <span>{m[1]}</span>
            <span className="os-t-mono-small im-key" data-testid="s14-key">{key}</span>
          </li>
        ) : (
          <li key={i}>{keepUnits(line)}</li>
        );
      })}
    </ul>
  );
}

function stopWords(stop: ImportStop): { title: string; fix: string; key?: string | null } {
  switch (stop.code) {
    case "lookupTables": return { title: STATES.lookupTables, fix: STATES.lookupTablesFix };
    case "outsideSigner": return { title: STATES.outsideSigner, fix: STATES.outsideSignerFix, key: stop.key };
    case "nothingToRun": return { title: STATES.nothingToRun, fix: STATES.nothingToRunFix };
    default: return { title: stop.message, fix: "" };
  }
}
