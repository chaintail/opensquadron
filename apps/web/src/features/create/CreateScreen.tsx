/**
 * S04 Create squadron: members with their permission chips, threshold, time lock and rent collector
 * with safe defaults, the creation fee read from chain, and the health of the result before anything
 * is signed. The chain half is engine.ts; the wallet step is SignSheet.tsx.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button, KitStyles, NBSP, SectionHead, shortKey, Tag } from "@opensquadron/ui-web";
import { IdentityControl, Link, ReadErrorText, useIdentity, useOpenIdentity, usePushedScreen, useSettings } from "../../app/index.ts";
import { addSquadron, openSquadron, renameSquadron } from "../squadrons/book.ts";
import { useBook } from "../squadrons/useBook.ts";
import { useChain } from "./chain.ts";
import "./create.css";
import { AddressInput, Field, PermissionChip, RemoveIcon, Segmented, Skel, Stepper, VerdictMark } from "./parts.tsx";
import { SignSheet } from "./SignSheet.tsx";
import { Receipt } from "./Receipt.tsx";
import { loadReceipt, recoveryKey, validLabel } from "./recovery.ts";
import type { CreationReceipt, Saved } from "./recovery.ts";
import {
  canParticipate, createArgs, defaultForm, everyRoleCovered, feeText, healthOf, importMembers, isWalletKey, lockOf, lockText, majority, MAX_MEMBERS, membersOf, newRow, readRow, summaryOf, thresholdOf, voters,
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
  const { settings } = useSettings();
  const trailing = useMemo(() => <IdentityControl />, []);
  usePushedScreen({ title: WORDS.title, back: "/squadrons", backLabel: "Squadrons", trailing });
  // Account switches invalidate the entire review and restore only the new owner's public receipt.
  const session = identity.mode === "wallet" ? [identity.key, identity.walletName] : [identity.mode];
  const lastWallet = useRef<string | null>(null);
  const changed = identity.mode === "wallet" && lastWallet.current !== null && lastWallet.current !== identity.key;
  useEffect(() => {
    if (identity.mode === "wallet") lastWallet.current = identity.key;
  }, [identity]);
  return <CreationForm key={JSON.stringify([settings.network, ...session])} changed={changed} />;
}

function CreationForm({ changed }: { changed: boolean }) {
  const { identity } = useIdentity();
  const { settings } = useSettings();
  const connect = useOpenIdentity();
  const you = identity.mode === "wallet" ? identity.key : null;
  const walletName = identity.mode === "wallet" ? identity.walletName : "";
  const [form, setForm] = useState<Form>(defaultForm);
  const [signing, setSigning] = useState(false);
  const owner = useMemo(() => you ? { creator: you, network: settings.network } : null, [you, settings.network]);
  const [created, setCreated] = useState<CreationReceipt | null>(null);
  const [saved, setSaved] = useState<Saved>(() => owner && loadReceipt(owner));
  const [notice, setNotice] = useState(changed ? "Wallet changed. Start a new draft here or reconnect your previous wallet to check its creation." : "");
  const [list, setList] = useState<string | null>(null);
  const [listIssue, setListIssue] = useState("");
  const { change, persistent } = useBook();
  const chain = useChain(you);
  const rpc = chain.status === "ready" ? chain.rpc : null;
  const actions = useRef<HTMLDivElement>(null);
  const closeSign = useCallback(() => {
    const opener = actions.current?.querySelector("button");
    setSigning(false);
    setSaved(owner && loadReceipt(owner));
    // Closing disposes of the frozen intent and dialog together, so native close cannot restore focus.
    if (opener) requestAnimationFrame(() => {
      if (opener.isConnected && !opener.disabled && !document.querySelector("dialog[open]")) opener.focus({ preventScroll: true });
    });
  }, [owner]);
  useEffect(() => {
    if (!owner) return;
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === recoveryKey(owner)) closeSign();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [owner, closeSign]);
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
  const total = 1 + form.rows.length;
  const lostVoters = form.threshold !== null && form.threshold > voterCount && voterCount > 0;
  const missingRole = members.some((m) => !canParticipate(m));
  const badName = !validLabel(form.name);

  const patch = useCallback((f: (form: Form) => Form) => setForm(f), []);
  const setRow = (id: number, p: Partial<MemberRow>) => patch((f) => ({ ...f, rows: f.rows.map((r) => (r.id === id ? { ...r, ...p } : r)) }));
  const focusAfterChange = (id: string) => requestAnimationFrame(() =>
    document.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.focus());
  const addRow = () => {
    if (total >= MAX_MEMBERS) return;
    patch((f) => ({ ...f, rows: [...f.rows, newRow(f.nextId)], nextId: f.nextId + 1 }));
    focusAfterChange(`s04-member-${total + 1}-address`);
  };
  const removeRow = (id: number, number: number) => {
    patch((f) => ({ ...f, rows: f.rows.filter((r) => r.id !== id) }));
    focusAfterChange(total > 2 ? `s04-member-${Math.min(number, total - 1)}-address` : "s04-add-member");
  };
  const importList = () => {
    if (list === null) return;
    const result = importMembers(form, you, list);
    if (!result.ok) { setListIssue(result.error); return; }
    setForm(result.form);
    setList(null);
    setListIssue("");
    focusAfterChange(`s04-member-${result.form.rows.length + 1}-address`);
  };

  // ---- what stands in place of the button ----
  const stop: string | null =
    identity.mode === "watch" ? `${ADDED.watchOnly} ${ADDED.watchOnlyFix}`
    : identity.mode === "none" ? ADDED.walletNeeded
    : chain.status === "needsPair" ? ADDED.needSecondEndpoint
    : null;
  const canCreate = stop === null && args !== null && saved === null && !badName && list === null && fee.state === "ready";
  const done = useCallback((ticket: CreationReceipt) => {
    change((b) => openSquadron(renameSquadron(addSquadron(b, ticket.multisig), ticket.multisig, ticket.label), ticket.multisig));
    setCreated(ticket);
    setSigning(false);
  }, [change]);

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
  const badSeconds = form.lock === "custom" && form.customSeconds !== "" && !lock.ok;

  const ticket = created ?? (!signing && saved && typeof saved === "object" ? saved : null);
  if (ticket) return <Receipt key={ticket.signature} ticket={ticket} confirmed={!!created} chain={chain} saved={persistent}
    onCreated={done} onClosed={(message) => {
      if (created) setForm(defaultForm());
      setCreated(null);
      setNotice(message);
      closeSign();
    }} />;

  const feeRow = (
    <div className="s04-fee" data-testid="s04-fee" data-state={fee.state}>
      <span className="os-t-label">{WORDS.creationFee}</span>
      <span className="os-t-mono s04-fee__value" data-numeric="">
        {"fee" in fee ? feeText(fee.fee.sol) : <Skel />}
      </span>
      <span className="os-t-caption s04-fee__source">{fee.state === "ready" ? WORDS.readFromChain : fee.state === "stale" ? "Last estimate"
        : fee.state === "refreshing" ? "Checking again…" : fee.state === "loading" ? ADDED.feeLoading : "Unavailable"}</span>
    </div>
  );

  if (stop !== null || typeof saved === "string" || (you && !isWalletKey(you))) {
    const unavailable = saved === "blocked" || saved === "invalid";
    return <div className="s04 s04--result" data-testid="s04">
      <KitStyles />
      <section className="os-card s04-result" data-testid="s04-stop">
        <h1 className="os-t-title">{identity.mode !== "wallet" ? "Choose a signing wallet" :
          chain.status === "needsPair" ? "Set up both providers" : unavailable ? "Check browser storage" : "Choose another wallet"}</h1>
        <p className="os-t-body s04-sub">{stop ?? (saved === "blocked" ? ADDED.cannotSave : saved === "invalid"
          ? "This browser has an incomplete creation record. Check your saved squadrons and wallet history before continuing."
          : "This address can’t sign as a member. Connect a wallet with a signing key.")}</p>
        {identity.mode !== "wallet" && <>
          <p className="os-t-body s04-sub">You’ll be the first member. Add the other wallets, choose how many must approve and review the costs before signing.</p>
          {chain.status === "ready" && feeRow}
        </>}
        {identity.mode === "wallet" && chain.status === "needsPair"
          ? <Link to="/settings" className="os-btn os-btn--primary">{ADDED.openSettings}</Link>
          : unavailable
            ? <><Button wide tone="primary" onClick={closeSign}>{WORDS.tryAgain}</Button><Link className="os-btn os-btn--secondary" to="/squadrons">View squadrons</Link></>
            : <Button tone="primary" wide glyph="wallet" onClick={connect}>Connect wallet</Button>}
      </section>
    </div>;
  }

  return (
    <div className="s04" data-testid="s04" data-state={fee.state === "loading" ? "loading" : fee.state === "error" ? "error" : "ready"}>
      <KitStyles />
      <h1 className="sr-only">{WORDS.title}</h1>
      {notice && <p className="s04-note s04-note--review" role="status">{notice}</p>}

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
          <Field label={WORDS.name} htmlFor={nameId} testId="s04-name-field" id={`${nameId}-name-msg`}
            message={badName ? "Use up to 40 visible characters." : undefined} control={
            <div className="s04-box">
              <input id={nameId} className="s04-input os-t-body" data-testid="s04-name" autoComplete="off" placeholder="Optional · Saved on this device"
                aria-invalid={badName || undefined} aria-describedby={badName ? `${nameId}-name-msg` : undefined}
                value={form.name} onChange={(e) => { const name = e.target.value; patch((f) => ({ ...f, name })); }} />
            </div>
          } />

          <section className="s04-group" aria-labelledby={`${nameId}-members`}>
            <SectionHead title={WORDS.members} id={`${nameId}-members`} />
            <p className="s04-sub os-t-caption">Members can propose transactions, vote on them or execute approved ones. Select their permissions below.</p>
            <ul className="s04-members" data-testid="s04-members">
              {you !== null ? (
                <li className="s04-member" data-testid="s04-member-1">
                  <div className="s04-member__who">
                    <span className="os-t-label">{WORDS.you}</span>
                    <span className="os-t-mono-small s04-member__key">{you}</span>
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
                const message = read.kind === "bad" ? WORDS.badAddress : read.kind === "duplicate" ? ADDED.duplicate
                  : read.kind === "unusable" ? "This address can’t sign. Enter the member’s wallet address."
                  : read.kind === "empty" && form.rows.length > 1 ? "Enter a wallet address or remove this row."
                  : undefined;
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
                      <button type="button" className="os-iconbtn" aria-label={ADDED.removeMember(n)} title={WORDS.remove} data-testid={`s04-member-${n}-remove`} onClick={() => removeRow(row.id, n)}>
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
            {missingRole && <Line mark="stop">{ADDED.needsRole}</Line>}
            {list === null
              ? <div className="s04-add">
                  <Button small glyph="plus" disabled={total >= MAX_MEMBERS} onClick={addRow} testId="s04-add-member">{WORDS.addMember}</Button>
                  <Button small glyph="paste" tone="quiet" testId="s04-paste"
                    disabled={members.length >= MAX_MEMBERS}
                    onClick={() => { setList(""); setListIssue(""); focusAfterChange("s04-list"); }}>Paste list</Button>
                </div>
              : <section className="s04-import">
                  <label className="os-t-label" htmlFor={`${nameId}-list`}>Paste public wallet addresses</label>
                  <p className="os-t-caption s04-sub">Use one per line or separate them with commas. Never paste recovery phrases or private keys.</p>
                  <textarea id={`${nameId}-list`} data-testid="s04-list" rows={4} spellCheck={false} autoCapitalize="off"
                    className="s04-box os-t-mono" autoCorrect="off" autoComplete="off" value={list}
                    aria-invalid={!!listIssue} aria-describedby={listIssue ? `${nameId}-list-error` : undefined}
                    onChange={(e) => { setList(e.target.value); setListIssue(""); }} />
                  {listIssue && <p className="s04-msg os-t-caption" id={`${nameId}-list-error`} role="alert">{listIssue}</p>}
                  <div className="s04-add">
                    <Button small tone="primary" testId="s04-import" onClick={importList} disabled={!list}>Add addresses</Button>
                    <Button small tone="quiet" onClick={() => { setList(null); focusAfterChange("s04-paste"); }}>Cancel</Button>
                  </div>
                </section>}
            {total === MAX_MEMBERS && <p className="os-t-caption s04-sub">You can start with 16 members. Propose additional members after creation.</p>}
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
            {voterCount > 0 && !lostVoters && <p className="os-t-body s04-sentence" data-numeric="" data-testid="s04-threshold-sentence">
              {members.length === voterCount ? WORDS.thresholdSentence(threshold, voterCount) :
                voterCount === 1 ? "Only one member can vote." : `${threshold} of ${voterCount} voting members must approve.`}
            </p>}
            {covered && !missingRole && h2 && h2.mark !== "pass" ? <Line mark={h2.mark} testId="s04-threshold-line">{h2.evidence}</Line> : null}
            {threshold === voterCount && voterCount > 1 && <p className="os-t-caption s04-sub">Losing one voting key would block future approvals.</p>}
            {form.threshold !== null && voterCount > 0 && <Button small tone="quiet" className="s04-reset" testId="s04-majority"
              onClick={() => patch((f) => ({ ...f, threshold: null }))}>Use majority · {majority(voterCount)} of {voterCount}</Button>}
          </section>

          <section className="s04-group" aria-labelledby={`${nameId}-lock`}>
            <SectionHead title={WORDS.timeLock} id={`${nameId}-lock`} />
            <p className="s04-sub os-t-caption">How long members must wait after approval before they can execute.</p>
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
                  <textarea id={secondsId} rows={1} className="s04-input s04-seconds os-t-mono" data-testid="s04-timelock-seconds" inputMode="numeric" autoComplete="off" placeholder="Whole seconds" aria-invalid={badSeconds || undefined}
                    aria-describedby={badSeconds ? `${secondsId}-msg` : undefined} value={form.customSeconds}
                    onChange={(e) => { const customSeconds = e.target.value; patch((f) => ({ ...f, customSeconds })); }} />
                </div>
              } />
            ) : null}
            {lockLine !== null ? <Line mark="review" testId="s04-timelock-line">{lockLine}</Line> : null}
            {lock.ok && lock.seconds > 0 && form.lock === "custom" ? <p className="os-t-caption s04-sub" data-numeric="">{lockText(lock.seconds)}</p> : null}
          </section>

          <section className="s04-group" aria-labelledby={`${nameId}-rent`}>
            <SectionHead title={WORDS.rentCollector} id={`${nameId}-rent`} />
            <p className="s04-sub os-t-caption">Vault 0 returns rent from closed proposals to the shared treasury.</p>
            <Segmented
              testId="s04-rent-collector"
              label={WORDS.rentCollector}
              choices={rentChoices}
              value={form.rent}
              onChange={(v) => patch((f) => ({ ...f, rent: v as RentChoice }))}
            />
            {form.rent === "none" ? <Line mark="review" testId="s04-rent-line">{WORDS.rentLocked}</Line> : null}
          </section>

          <div className="s04-cost">
            {feeRow}
            <p className="os-t-caption s04-sub">You’ll also pay account rent and a network fee. Review the total before signing.</p>
          </div>
        </section>

        <aside className="os-card s04-preview" aria-label={WORDS.health} data-testid="s04-health">
          <h2 className="os-t-heading s04-previewtitle">{WORDS.health}</h2>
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
              </li>
            ))}
          </ul>

          <div className="s04-actions" ref={actions}>
            <Button tone="primary" wide disabled={!canCreate} onClick={() => { setNotice(""); setSigning(true); }} testId="s04-create">Review squadron</Button>
          </div>
          <p className="s04-keyline os-t-mono-small" data-testid="s04-keyline">
            {identity.mode === "wallet" ? WORDS.signsWith(walletName, shortKey(identity.key)) : NBSP}
          </p>
        </aside>
      </div>

      {signing && args !== null && chain.status === "ready" ? (
        <SignSheet onClose={closeSign} chain={chain} args={args} label={form.name.trim()} onRecorded={setSaved} onCreated={done}
          onInterruption={setNotice}
          estimate={fee} onFeeChange={(refresh) => {
            setNotice("The creation fee changed. Check the new amount before reviewing again.");
            if (refresh) retry();
          }} />
      ) : null}
    </div>
  );
}
