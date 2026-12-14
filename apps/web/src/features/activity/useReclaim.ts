/**
 * The reclaim sheet's states, in place: checking, ready (or the block that stands where the hold
 * would be), wallet, sending, result. Nothing reaches the wallet unless the two-endpoint read
 * matched, the program will close this proposal, the close was built on this device and
 * `verifyPrepared` accepted it against the intent of what the sheet showed. The wallet's bytes are
 * compared with the checked ones before anything is sent.
 */
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, Sig, U64 } from "@opensquadron/contracts";
import { verifySignedTransaction } from "../sign/intent.ts";
import { BROADCAST_EXPIRED_MESSAGE } from "../../data/live/broadcast.ts";
import type { BlockedReason } from "./model.ts";
import { checkBeforeWallet, sameReclaim } from "./reclaim.ts";
import type { ReclaimPort, ReclaimRead } from "./reclaim.ts";
import { W } from "./words.ts";
import type { Settings } from "../../app/settings.ts";
import { SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import { terminalFor } from "../send/settlement.ts";
import { changeReceipt, matchesReceipt, readReceipt, receiptKey, receiptStorage, reserveReceipt, removeReceipt } from "./recovery.ts";
import { useReviewSigner } from "../../app/reviewSigner.ts";
import { bindTransactionGuard } from "../../app/transactionGuard.ts";
import { errorMessage } from "../../app/readError.ts";

/** An already-signed reclaim close held until confirmed, failed, or proven expired on both endpoints. */
type ReclaimSummary = Pick<ReclaimRead, "collector" | "actions">;
export interface PendingReclaim {
  readonly read: ReclaimSummary;
  readonly signature: Sig;
  readonly lastValidBlockHeight: number;
}

export type Block = { kind: "endpoints" } | { kind: "gone" } | { kind: "refused"; message: string } | { kind: "rule"; reason: BlockedReason };

export type Phase =
  | { p: "checking" }
  | { p: "retired" }
  | { p: "error"; message: string }
  | { p: "blocked"; block: Block; read?: ReclaimRead }
  | { p: "ready"; read: ReclaimRead }
  | { p: "wallet"; read: ReclaimRead }
  | { p: "sending"; read: ReclaimSummary; signature: Sig; watching: boolean }
  | { p: "pending"; read: ReclaimSummary; signature: Sig; message?: string }
  | { p: "done"; read: ReclaimSummary; signature: Sig }
  | { p: "failed"; read: ReclaimSummary; word: string; message: string; signature?: Sig };

const CHANGE = "The proposal or rent destination changed. Open it again to check the details.";

interface Prepared {
  read: ReclaimRead;
  prepared: PreparedTx;
  bytes: Uint8Array;
}

export interface FlowInput {
  /** Null while the sheet is closed: nothing is read until a person opens it. */
  port: ReclaimPort | null;
  settings: Settings;
  multisig: Address;
  index: U64;
  /** The connected key, or null when watching or not connected. */
  signer: Address | null;
  /** Optional already-signed undecided reclaim held across sheet closes. */
  pending?: PendingReclaim | null;
  onPendingChange?: (pending: PendingReclaim | null) => void;
  onSettled?: () => void;
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function walletClosed(e: unknown): boolean {
  const name = e instanceof Error ? e.name : "";
  const text = e instanceof Error ? e.message : String(e);
  return /reject|cancel|closed|denied|declined/i.test(`${name} ${text}`);
}

function plain(e: unknown): string {
  const text = errorMessage(e);
  return text.length > 140 ? `${text.slice(0, 137)}…` : text;
}

export function useReclaim({ port, settings, multisig, index, signer, pending: initialPendingProp, onPendingChange, onSettled }: FlowInput) {
  // SheetHost is keyed by the open proposal and unmounts this flow on dismissal.
  const { current: reviewing, signTransaction } = useReviewSigner();
  const retired = !!port && !!signer && !reviewing();
  const record = signer ? receiptKey(settings.network, multisig, index, signer) : null;
  const [phase, setPhase] = useState<Phase>({ p: "checking" });
  const generation = useRef(0);
  const ready = useRef<Prepared | null>(null);
  const pendingRef = useRef<PendingReclaim | null>(initialPendingProp ?? null);
  const broadcastAbort = useRef<AbortController | null>(null);
  const settled = useRef(onSettled);
  settled.current = onSettled;
  const pendingChanged = useRef(onPendingChange);
  pendingChanged.current = onPendingChange;

  const setPending = useCallback((next: PendingReclaim | null) => {
    pendingRef.current = next;
    pendingChanged.current?.(next);
  }, []);

  // A request already released keeps its receipt. Stop any further delivery
  // attempts, leaving the separate status-only operation available.
  useLayoutEffect(() => {
    if (retired && phase.p === "sending" && !phase.watching) {
      broadcastAbort.current?.abort();
      setPhase({ p: "pending", read: phase.read, signature: phase.signature });
    }
  }, [retired, phase]);

  const settle = useCallback(async (entry: PendingReclaim, gen: number, wire?: string) => {
    if (!port) return;
    broadcastAbort.current?.abort();
    const abort = new AbortController();
    broadcastAbort.current = abort;
    const resumeOnly = wire === undefined;
    const current = () => gen === generation.current && !abort.signal.aborted;
    const uncertain = (message?: string) => {
      if (current()) setPhase({ p: "pending", read: entry.read, signature: entry.signature, message });
    };
    if (!record || !entry.read.collector) return uncertain("Couldn’t verify this receipt. Reopen Activity to check it again.");
    const expected = { collector: entry.read.collector, signature: entry.signature, lastValidBlockHeight: entry.lastValidBlockHeight };
    const matches = () => matchesReceipt(readReceipt(receiptStorage(), record), expected);
    const changed = "This receipt changed or is unavailable. Reopen Activity to check it again.";
    setPhase({ p: "sending", read: entry.read, signature: entry.signature, watching: resumeOnly });
    try {
      if (resumeOnly) await verifySigningNetwork(settings);
      if (!current()) return;
      if (!matches()) return uncertain(changed);
      const outcome = await port.broadcast(wire ?? "", entry.lastValidBlockHeight, {
        signature: entry.signature,
        resumeOnly,
        signal: abort.signal,
      });
      if (!current()) return;
      if (!resumeOnly && !reviewing()) return uncertain();
      if (outcome.state === "cancelled" || outcome.state === "undecided") return uncertain();
      if (!terminalFor(outcome, entry.signature, resumeOnly)) return uncertain("Couldn’t verify the signature. Check its status again.");
      await verifySigningNetwork(settings);
      if (!current()) return;
      if (resumeOnly && outcome.state === "confirmed") {
        // A previous tab may have left an obsolete receipt. Confirm closure itself
        // on both endpoints before marking the rent as reclaimed.
        const state = await port.read(multisig, index);
        if (!current()) return;
        if (state.kind !== "gone") return uncertain("The proposal still appears open. Check its status again.");
        await verifySigningNetwork(settings);
        if (!current()) return;
      }
      if (!matches()) return uncertain(changed);
      const removed = await changeReceipt(record, () => current() && (resumeOnly || reviewing()) && removeReceipt(receiptStorage(), record, expected));
      if (!current()) return;
      if (!removed && !resumeOnly && !reviewing()) return uncertain();
      if (!removed) return uncertain("Couldn’t clear the saved receipt. Check site storage and try again.");
      setPending(null);
      switch (outcome.state) {
        case "confirmed":
          setPhase({ p: "done", read: entry.read, signature: outcome.signature });
          settled.current?.();
          return;
        case "notSent":
          setPhase({ p: "failed", read: entry.read, word: W.sheetNotSent, message: plain(new Error(outcome.message)) });
          return;
        case "failed":
          setPhase({ p: "failed", read: entry.read, word: W.sheetFailed, message: W.sheetNetworkRefused, signature: outcome.signature });
          return;
        case "expired":
          setPhase({ p: "failed", read: entry.read, word: W.sheetFailed, message: BROADCAST_EXPIRED_MESSAGE, signature: outcome.signature });
          return;
      }
    } catch (e) {
      uncertain(e instanceof SigningNetworkError ? e.message : "Couldn’t check this reclaim. Check your connection and retry.");
    }
  }, [port, multisig, index, record, settings, setPending, reviewing]);

  // Check again just before signing. A different tab may have created a receipt
  // while this one displayed the sheet. A broken record is never an empty slot.
  const restore = useCallback((gen: number): boolean => {
    if (!record || !port) return true;
    if (pendingRef.current) {
      void settle(pendingRef.current, gen);
      return true;
    }
    const saved = readReceipt(receiptStorage(), record);
    if (saved.kind === "empty") return false;
    if (saved.kind !== "pending") {
      setPhase({ p: "error", message: saved.kind === "unavailable"
        ? "Allow local storage so this browser can check for an earlier reclaim."
        : "The saved reclaim receipt is unreadable. Check the proposal and your wallet history before continuing." });
      return true;
    }
    const { collector, signature, lastValidBlockHeight } = saved.receipt;
    const entry: PendingReclaim = { read: { actions: [], collector }, signature, lastValidBlockHeight };
    setPending(entry);
    void settle(entry, gen);
    return true;
  }, [record, port, setPending, settle]);

  /** Read both endpoints, decide, build and check. Returns the checked transaction or sets a block. */
  const check = useCallback(async (gen: number): Promise<Prepared | null> => {
    if (!port || !signer) return null;
    const live = () => gen === generation.current && reviewing();
    if (!live()) return null;
    let read: ReclaimRead;
    try {
      const r = await port.read(multisig, index);
      if (!live()) return null;
      if (r.kind === "mismatch") {
        setPhase({ p: "blocked", block: { kind: "endpoints" } });
        return null;
      }
      if (r.kind === "gone") {
        setPhase({ p: "blocked", block: { kind: "gone" } });
        return null;
      }
      read = r;
    } catch (e) {
      if (live()) setPhase({ p: "error", message: plain(e) });
      return null;
    }
    if (read.blocked) {
      setPhase({ p: "blocked", read, block: { kind: "rule", reason: read.blocked } });
      return null;
    }
    let prepared: PreparedTx;
    try {
      prepared = await port.prepare(read, signer);
    } catch (e) {
      if (!live()) return null;
      if (/two independent endpoints must agree|did not match/i.test(plain(e))) setPhase({ p: "blocked", read, block: { kind: "endpoints" } });
      else setPhase({ p: "error", message: plain(e) });
      return null;
    }
    if (!live()) return null;
    // The intent is made only from what this sheet showed; nothing in it comes from `prepared`.
    const verdict = checkBeforeWallet(prepared, signer, read);
    if (!verdict.ok) {
      setPhase({ p: "blocked", read, block: { kind: "refused", message: verdict.refusal.message } });
      return null;
    }
    return { read, prepared, bytes: verdict.bytes };
  }, [port, signer, multisig, index, reviewing]);

  const start = useCallback(() => {
    const gen = ++generation.current;
    ready.current = null;
    if (restore(gen)) return;
    setPhase({ p: "checking" });
    void check(gen).then((r) => {
      if (!r || gen !== generation.current) return;
      ready.current = r;
      setPhase({ p: "ready", read: r.read });
    });
  }, [check, restore]);

  useLayoutEffect(() => {
    if (port && signer) start();
    return () => {
      generation.current++;
      broadcastAbort.current?.abort();
    };
  }, [port, signer, start]);

  /** Consume a single hold before any await. Never replace a reviewed intent silently. */
  const confirm = useCallback(async () => {
    const gen = generation.current;
    if (!reviewing() || restore(gen)) return;
    const shown = ready.current;
    if (!shown || !port || !signer || !signTransaction || !record) return;
    ready.current = null;
    setPhase({ p: "checking" });
    const r = await check(gen);
    if (!r || gen !== generation.current || !reviewing()) return;
    if (!sameReclaim(shown.read, r.read)) {
      setPhase({ p: "blocked", block: { kind: "refused", message: CHANGE } });
      return;
    }
    if (restore(gen)) return;
    const { read, prepared, bytes } = r;
    setPhase({ p: "wallet", read });
    let signed: Uint8Array;
    try {
      const tx = bindTransactionGuard(VersionedTransaction.deserialize(bytes), () => gen === generation.current && reviewing());
      const out = await signTransaction(tx);
      signed = out.serialize();
    } catch (e) {
      if (gen !== generation.current) return;
      setPhase({ p: "failed", read, word: W.sheetNotSent, message: walletClosed(e) ? W.sheetWalletClosed : plain(e) });
      return;
    }
    if (gen !== generation.current || !reviewing()) return;
    const verified = verifySignedTransaction(bytes, signed, signer);
    if (!verified.ok) {
      setPhase({ p: "failed", read, word: W.sheetNotSent, message: verified.reason });
      return;
    }
    try {
      const finalRead = await port.read(multisig, index);
      if (gen !== generation.current || !reviewing()) return;
      if (!sameReclaim(read, finalRead)) {
        setPhase({ p: "failed", read, word: W.sheetNotSent, message: finalRead.kind === "mismatch"
          ? "The endpoints disagree. Check the proposal again." : CHANGE });
        return;
      }
      await verifySigningNetwork(settings);
      if (gen !== generation.current || !reviewing()) return;
    } catch (e) {
      if (gen === generation.current) setPhase({ p: "failed", read, word: W.sheetNotSent,
        message: e instanceof SigningNetworkError ? e.message : "Couldn’t confirm the rent destination again. Check both endpoints and retry." });
      return;
    }
    const signedB64 = b64(signed);
    const signature = verified.signature;
    const entry: PendingReclaim = {
      read,
      signature,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
    };
    // A public receipt must be durable before the first broadcast. Serialize
    // competing tabs where Web Locks is available. No key or wire is stored.
    const expected = read.collector ? { signature, collector: read.collector, lastValidBlockHeight: entry.lastValidBlockHeight } : null;
    const active = () => gen === generation.current && reviewing();
    const saved = expected && await changeReceipt(record, () => active() && reserveReceipt(receiptStorage(), record, expected));
    if (!active()) {
      if (saved && expected) await changeReceipt(record, () => removeReceipt(receiptStorage(), record, expected));
      return;
    }
    if (!saved) {
      if (!restore(gen)) setPhase({ p: "failed", read, word: W.sheetNotSent,
        message: "Couldn’t save a recovery receipt. Free some storage and try again." });
      return;
    }
    setPending(entry);
    await settle(entry, gen, signedB64);
  }, [port, signer, record, multisig, index, settings, signTransaction, reviewing, check, setPending, settle, restore]);

  const retry = start;
  const interrupted = retired && (phase.p === "ready" || phase.p === "checking" || phase.p === "error" ||
    phase.p === "wallet" || (phase.p === "failed" && !phase.signature));
  return { phase: interrupted ? { p: "retired" } as const : phase, confirm, retry };
}
