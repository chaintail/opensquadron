/**
 * S04 Create squadron: members with their permission chips, threshold, time lock and rent collector
 * with safe defaults, the creation fee read from chain, and the health of the result before anything
 * is signed. The chain half is engine.ts; the wallet step is SignSheet.tsx.
 */
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { Button, KeyText, KitStyles, NBSP, SectionHead, shortKey, Tag } from "@opensquadron/ui-web";
import { Link, navigate, ReadErrorText, useIdentity } from "../../app/index.ts";
import { addSquadron, markPendingSquadron, openSquadron, renameSquadron } from "../squadrons/book.ts";
import { useBook } from "../squadrons/useBook.ts";
import { useChain } from "./chain.ts";
import "./create.css";
import { AddressInput, Field, PermissionChip, RemoveIcon, Segmented, Skel, Stepper, VerdictMark } from "./parts.tsx";
import { SignSheet } from "./SignSheet.tsx";
import type { PendingCreate } from "./send.ts";
import {
  createArgs, defaultForm, everyRoleCovered, feeText, healthOf, lockOf, lockText, MAX_MEMBERS, membersOf, newRow, readRow, rowsInvalid, summaryOf, thresholdOf, voters,
} from "./model.ts";
import type { Form, LockChoice, Mark, MemberRow, Perms, RentChoice } from "./model.ts";
import { useFee } from "./useFee.ts";
import { ADDED, WORDS } from "./words.ts";

type Chip = keyof Perms;
const CHIPS: readonly { key: Chip; label: string }[] = [
  { key: "propose", label: WORDS.propose },
  { key: "vote", label: WORDS.vote },
  { key: "execute", label: WORDS.execute },
];
const MARK_WORD: Record<Mark, string> = { pass: WORDS.markPass, review: WORDS.markLook, stop: WORDS.markStop };

/** One line of consequence under a field, with the mark of its severity. */
function Line({ mark, children, testId }: { mark: Mark; children: ReactNode; testId?: string }) {
  return (
    <p className={`s04-line s04-line--${mark} os-t-caption`} role="status" data-testid={testId}>
      <VerdictMark mark={mark} word={MARK_WORD[mark]} />
      <span>{children}</span>
    </p>
  );
}

export function CreateScreen() {
  const { identity } = useIdentity();
  const you = identity.mode === "wallet" ? identity.key : null;
  const walletName = identity.mode === "wallet" ? identity.walletName : "";
  const [form, setForm] = useState<Form>(defaultForm);
  const [signing, setSigning] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingCreate | null>(null);
  const { change } = useBook();
  const chain = useChain(you);
  const rpc = chain.status === "ready" ? chain.rpc : null;
  const endpoints = chain.status === "ready" ? chain.endpoints : undefined;
  const broadcast = chain.status === "ready" ? chain.broadcast : undefined;
  useEffect(() => {
    setPending(null);
  }, [you]);
  const { fee, retry } = useFee(rpc);
  const nameId = useId();
  const secondsId = useId();

  const members = useMemo(() => membersOf(form, you), [form, you]);
  const threshold = thresholdOf(form, members);
  const voterCount = voters(members);
  const lock = lockOf(form);
  // A draft has no reading time: the checks stamp it on their findings and the screen never shows it.
  const health = useMemo(() => healthOf(form, you, 0), [form, you]);
  const summary = summaryOf(health);
  const h2 = health.find((h) => h.id === "h2");
  const args = you !== null ? createArgs(form, you) : null;
  const covered = everyRoleCovered(members);
  const invalid = rowsInvalid(form, you);
  const total = members.length + form.rows.filter((r) => readRow(form, r, you).kind === "empty").length;

  const patch = useCallback((f: (form: Form) => Form) => setForm(f), []);
  const setRow = (id: number, p: Partial<MemberRow>) => patch((f) => ({ ...f, rows: f.rows.map((r) => (r.id === id ? { ...r, ...p } : r)) }));
  const addRow = () => patch((f) => ({ ...f, rows: [...f.rows, newRow(f.nextId)], nextId: f.nextId + 1 }));
  const removeRow = (id: number) => patch((f) => ({ ...f, rows: f.rows.filter((r) => r.id !== id) }));

  // ---- what stands in place of the button ----
  const stop: string | null =
    identity.mode === "watch" ? `${ADDED.watchOnly} ${ADDED.watchOnlyFix}`
    : identity.mode === "none" ? ADDED.walletNeeded
    : chain.status === "needsPair" ? ADDED.needSecondEndpoint
    : null;
  const canCreate = stop === null && args !== null && !invalid && covered && lock.ok && total <= MAX_MEMBERS && fee.state !== "loading" && fee.state !== "error";

  const closeSign = useCallback(() => setSigning(false), []);
  const done = useCallback(
    (multisig: string, signature?: string) => {
      change((b) => {
        const added = signature ? markPendingSquadron(b, multisig, signature) : addSquadron(b, multisig);
        return openSquadron(renameSquadron(added, multisig, form.name), multisig);
      });
      setCreated(multisig);
    },
    [change, form.name],
  );

  const lockChoices = [
    { value: "60", label: WORDS.min1 },
    { value: "3600", label: WORDS.h1 },
    { value: "86400", label: WORDS.h24 },
    { value: "custom", label: WORDS.custom },
  ];
  const rentChoices = [
    { value: "vault0", label: WORDS.vault0 },
    { value: "none", label: WORDS.none },
  ];
  const lockLine = lock.ok && lock.seconds === 0 ? WORDS.noWait : null;
  const badSeconds = form.lock === "custom" && form.customSeconds.trim() !== "" && !lock.ok;

  if (created !== null) {
    return (
      <div className="s04 s04--result" data-testid="s04" data-state="created">
        <KitStyles />
        <section className="os-card s04-result" aria-labelledby="s04-result-title" data-testid="s04-result">
          <h1 className="os-t-title" id="s04-result-title">{WORDS.created}</h1>
          <p className="os-t-placard s04-label">{ADDED.newAddress}</p>
          <KeyText value={created} full testId="s04-result-address" />
          <Button tone="primary" wide testId="s04-open" onClick={() => navigate(`/s/${encodeURIComponent(created)}`)}>{WORDS.openSquadron}</Button>
        </section>
      </div>
    );
  }

  const feeRow = (
    <div className="s04-fee" data-testid="s04-fee" data-state={fee.state}>
      <span className="os-t-label">{WORDS.creationFee}</span>
      <span className="os-t-mono s04-fee__value" data-numeric="">
        {fee.state === "ready" || fee.state === "stale" ? feeText(fee.fee.sol) : <Skel />}
      </span>
      <span className="os-t-caption s04-fee__source">{WORDS.readFromChain}</span>
    </div>
  );

  return (
    <div className="s04" data-testid="s04" data-state={fee.state === "loading" ? "loading" : fee.state === "error" ? "error" : "ready"}>
      <KitStyles />
      <header className="s04-head">
        <h1 className="os-t-title s04-title">{WORDS.title}</h1>
      </header>

      {fee.state === "error" ? (
        <div className="s04-note s04-note--stop" role="alert" data-testid="s04-error">
          <p className="os-t-label">{fee.endpoints ? ADDED.endpointsDisagree : ADDED.feeFailed}</p>
          {fee.endpoints ? null : <p className="os-t-caption"><ReadErrorText error={fee.error} fallback={ADDED.feeFailedFix} /></p>}
          <Button small onClick={retry} testId="s04-retry">{WORDS.tryAgain}</Button>
        </div>
      ) : null}
      {fee.state === "stale" ? (
        <div className="s04-note s04-note--review" role="status" data-testid="s04-stale">
          <p className="os-t-label"><Tag id="stale" />{NBSP}{ADDED.feeStale}</p>
          <Button small onClick={retry}>{WORDS.tryAgain}</Button>
        </div>
      ) : null}

      <div className="s04-cols">
        <section className="os-card s04-form" aria-label={WORDS.title}>
          <Field label={WORDS.name} htmlFor={nameId} testId="s04-name-field" control={
            <div className="s04-box">
              <input id={nameId} className="s04-input os-t-body" data-testid="s04-name" maxLength={40} autoComplete="off" placeholder={ADDED.namePlaceholder} value={form.name} onChange={(e) => patch((f) => ({ ...f, name: e.target.value }))} />
            </div>
          } />

          <section className="s04-group" aria-labelledby={`${nameId}-members`}>
            <SectionHead title={WORDS.members} id={`${nameId}-members`} />
            <ul className="s04-members" data-testid="s04-members">
              {you !== null ? (
                <li className="s04-member" data-testid="s04-member-1">
                  <div className="s04-member__who">
                    <span className="os-t-label">{WORDS.you}</span>
                    <span className="os-t-mono-small s04-member__key">{shortKey(you)}</span>
                  </div>
                  <div className="s04-perms" role="group" aria-label={`${WORDS.you}`}>
                    {CHIPS.map((c) => (
                      <PermissionChip key={c.key} label={c.label} on={form.you[c.key]} accessible={ADDED.permissionOf(c.label, WORDS.you)} testId={`s04-member-1-${c.key}`} onChange={(on) => patch((f) => ({ ...f, you: { ...f.you, [c.key]: on } }))} />
                    ))}
                  </div>
                </li>
              ) : null}
              {form.rows.map((row, i) => {
                const n = i + 1 + (you !== null ? 1 : 0);
                const read = readRow(form, row, you);
                const message = read.kind === "bad" ? WORDS.badAddress : read.kind === "duplicate" ? ADDED.duplicate : undefined;
                const msgId = `${nameId}-m${row.id}`;
                return (
                  <li className="s04-member" key={row.id} data-testid={`s04-member-${n}`}>
                    <div className="s04-member__who">
                      <div className={`s04-box s04-box--grow${message ? " has-error" : ""}`}>
                        <AddressInput
                          testId={`s04-member-${n}-address`}
                          label={ADDED.memberKey(n)}
                          invalid={message !== undefined}
                          describedBy={message ? msgId : undefined}
                          placeholder={WORDS.address}
                          value={row.key}
                          onChange={(key) => setRow(row.id, { key })}
                        />
                      </div>
                      <button type="button" className="os-iconbtn" aria-label={ADDED.removeMember(n)} title={WORDS.remove} data-testid={`s04-member-${n}-remove`} onClick={() => removeRow(row.id)}>
                        <RemoveIcon />
                      </button>
                    </div>
                    {message ? <p className="s04-msg os-t-caption" role="alert" id={msgId}>{message}</p> : null}
                    <div className="s04-perms" role="group" aria-label={ADDED.memberKey(n)}>
                      {CHIPS.map((c) => (
                        <PermissionChip key={c.key} label={c.label} on={row[c.key]} accessible={ADDED.permissionOf(c.label, ADDED.memberKey(n))} testId={`s04-member-${n}-${c.key}`} onChange={(on) => setRow(row.id, { [c.key]: on } as Partial<MemberRow>)} />
                      ))}
                    </div>
                  </li>
                );
              })}
            </ul>
            {!covered && members.length > 0 ? <Line mark="stop" testId="s04-members-need">{ADDED.needEach}</Line> : null}
            <Button small className="s04-add" disabled={total >= MAX_MEMBERS} onClick={addRow} testId="s04-add-member">{WORDS.addMember}</Button>
          </section>

          <section className="s04-group" aria-labelledby={`${nameId}-threshold`}>
            <SectionHead title={WORDS.threshold} id={`${nameId}-threshold`} />
            <Stepper
              testId="s04-threshold"
              value={threshold}
              label={<span className="os-nowrap">{voterCount === 0 ? "0 of 0" : `${threshold} of ${voterCount}`}</span>}
              min={1}
              max={Math.max(1, voterCount)}
              disabled={voterCount === 0}
              decrease={ADDED.decrease}
              increase={ADDED.increase}
              onChange={(v) => patch((f) => ({ ...f, threshold: v }))}
            />
            {voterCount > 0 ? <p className="os-t-body s04-sentence" data-numeric="" data-testid="s04-threshold-sentence">{WORDS.thresholdSentence(threshold, voterCount)}</p> : null}
            {h2 && h2.mark !== "pass" ? <Line mark={h2.mark} testId="s04-threshold-line">{h2.evidence}</Line> : null}
          </section>

          <section className="s04-group" aria-labelledby={`${nameId}-lock`}>
            <SectionHead title={WORDS.timeLock} id={`${nameId}-lock`} />
            <Segmented
              testId="s04-timelock"
              label={WORDS.timeLock}
              choices={lockChoices}
              value={form.lock}
              onChange={(v) => patch((f) => ({ ...f, lock: v as LockChoice }))}
            />
            {form.lock === "custom" ? (
              <Field label={WORDS.seconds} htmlFor={secondsId} message={badSeconds ? ADDED.badSeconds : undefined} id={`${secondsId}-msg`} testId="s04-seconds-field" control={
                <div className={`s04-box${badSeconds ? " has-error" : ""}`}>
                  <input id={secondsId} className="s04-input os-t-mono" data-testid="s04-timelock-seconds" inputMode="numeric" autoComplete="off" placeholder="0" aria-invalid={badSeconds ? true : undefined} value={form.customSeconds} onChange={(e) => patch((f) => ({ ...f, customSeconds: e.target.value.replace(/\D/g, "").slice(0, 7) }))} />
                </div>
              } />
            ) : null}
            {lockLine !== null ? <Line mark="review" testId="s04-timelock-line">{lockLine}</Line> : null}
            {lock.ok && lock.seconds > 0 && form.lock === "custom" ? <p className="os-t-caption s04-sub" data-numeric="">{lockText(lock.seconds)}</p> : null}
          </section>

          <section className="s04-group" aria-labelledby={`${nameId}-rent`}>
            <SectionHead title={WORDS.rentCollector} id={`${nameId}-rent`} />
            <Segmented
              testId="s04-rent-collector"
              label={WORDS.rentCollector}
              choices={rentChoices}
              value={form.rent}
              onChange={(v) => patch((f) => ({ ...f, rent: v as RentChoice }))}
            />
            {form.rent === "none" ? <Line mark="review" testId="s04-rent-line">{WORDS.rentLocked}</Line> : null}
          </section>

          {feeRow}
        </section>

        <aside className="os-card s04-preview" aria-label={WORDS.health} data-testid="s04-health">
          <h2 className="os-t-placard s04-previewtitle">{WORDS.health}</h2>
          <p className={`s04-summary s04-summary--${summary.tone} os-t-label`} data-testid="s04-health-summary" role="status">
            <VerdictMark mark={summary.tone} word={MARK_WORD[summary.tone]} />
            <span data-numeric="">{summary.text}</span>
          </p>
          <ul className="s04-checks">
            {health.map((row) => (
              <li key={row.id} className={`s04-check s04-check--${row.mark}`} data-testid={`s04-health-${row.id}`} data-mark={row.mark}>
                <VerdictMark mark={row.mark} word={MARK_WORD[row.mark]} />
                <div className="s04-check__body">
                  <span className="os-t-label">{row.name}</span>
                  <span className="os-t-caption s04-check__evidence" data-numeric="" data-testid={`s04-health-${row.id}-evidence`}>{row.evidence}</span>
                </div>
                <span className="os-t-mono-small s04-check__tag">{MARK_WORD[row.mark]}</span>
              </li>
            ))}
          </ul>

          <div className="s04-actions">
            {stop !== null ? (
              <div className="os-block s04-stop" role="status" data-testid="s04-stop">
                <span>{stop}</span>
                {chain.status === "needsPair" ? <Link to="/settings" className="os-btn os-btn--small os-btn--secondary">{ADDED.openSettings}</Link> : null}
                {identity.mode === "none" ? <Link to="/connect" className="os-btn os-btn--small os-btn--secondary">{ADDED.connect}</Link> : null}
              </div>
            ) : (
              <Button tone="primary" wide disabled={!canCreate} onClick={() => setSigning(true)} testId="s04-create">{ADDED.create}</Button>
            )}
          </div>
          <p className="s04-keyline os-t-mono-small" data-testid="s04-keyline">
            {identity.mode === "wallet" ? WORDS.signsWith(walletName, shortKey(identity.key)) : NBSP}
          </p>
        </aside>
      </div>

      {signing && args !== null && rpc !== null ? (
        <SignSheet open onClose={closeSign} rpc={rpc} endpoints={endpoints} broadcast={broadcast} args={args} pending={pending} onPendingChange={setPending} onCreated={done} />
      ) : null}
    </div>
  );
}
