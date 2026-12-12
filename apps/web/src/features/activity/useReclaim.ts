/**
 * The reclaim sheet's states, in place: checking, ready (or the block that stands where the hold
 * would be), wallet, sending, result. Nothing reaches the wallet unless the two-endpoint read
 * matched, the program will close this proposal, the close was built on this device and
 * `verifyPrepared` accepted it against the intent of what the sheet showed. The wallet's bytes are
 * compared with the checked ones before anything is sent.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, Sig, U64 } from "@opensquadron/contracts";
import { verifySignedTransaction } from "../sign/intent.ts";
import { BROADCAST_EXPIRED_MESSAGE } from "../../data/live/broadcast.ts";
import type { BlockedReason } from "./model.ts";
import { checkBeforeWallet, sameReclaim } from "./reclaim.ts";
import type { ReclaimPort, ReclaimRead } from "./reclaim.ts";
import { W } from "./words.ts";
import { errorMessage } from "../../app/readError.ts";

/** An already-signed reclaim close held until confirmed, failed, or proven expired on both endpoints. */
export interface PendingReclaim {
  readonly read: ReclaimRead;
  readonly signedB64: string;
  readonly signature: Sig;
  readonly lastValidBlockHeight: number;
}

export type Block = { kind: "endpoints" } | { kind: "gone" } | { kind: "refused"; message: string } | { kind: "rule"; reason: BlockedReason };

export type Phase =
  | { p: "checking" }
  | { p: "error"; message: string }
  | { p: "blocked"; block: Block; read?: ReclaimRead }
  | { p: "ready"; read: ReclaimRead }
  | { p: "wallet"; read: ReclaimRead }
  | { p: "sending"; read: ReclaimRead; signature: Sig }
  | { p: "done"; read: ReclaimRead; signature: Sig }
  | { p: "failed"; read: ReclaimRead; word: string; message: string; signature?: Sig };

const CHANGE = "The proposal or rent destination changed. Open it again to check the details.";

interface Prepared {
  read: ReclaimRead;
  prepared: PreparedTx;
  bytes: Uint8Array;
}

export type SignTransaction = (tx: VersionedTransaction) => Promise<VersionedTransaction>;

export interface FlowInput {
  /** Null while the sheet is closed: nothing is read until a person opens it. */
  port: ReclaimPort | null;
  multisig: Address;
  index: U64;
  /** The connected key, or null when watching or not connected. */
  signer: Address | null;
  signTransaction: SignTransaction | undefined;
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

export function useReclaim({ port, multisig, index, signer, signTransaction, pending: initialPendingProp, onPendingChange, onSettled }: FlowInput) {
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

  const settle = useCallback(async (entry: PendingReclaim, resumeOnly: boolean, gen: number) => {
    if (!port) return;
    broadcastAbort.current?.abort();
    const abort = new AbortController();
    broadcastAbort.current = abort;
    setPhase({ p: "sending", read: entry.read, signature: entry.signature });
    try {
      const outcome = await port.broadcast(entry.signedB64, entry.lastValidBlockHeight, {
        signature: entry.signature,
        resumeOnly,
        signal: abort.signal,
      });
      if (gen !== generation.current || abort.signal.aborted || outcome.state === "cancelled") return;
      switch (outcome.state) {
        case "confirmed":
          setPending(null);
          setPhase({ p: "done", read: entry.read, signature: outcome.signature });
          settled.current?.();
          return;
        case "notSent":
          setPending(null);
          setPhase({ p: "failed", read: entry.read, word: W.sheetNotSent, message: plain(new Error(outcome.message)) });
          return;
        case "failed":
          setPending(null);
          setPhase({ p: "failed", read: entry.read, word: W.sheetFailed, message: W.sheetNetworkRefused, signature: outcome.signature });
          return;
        case "expired":
          setPending(null);
          setPhase({ p: "failed", read: entry.read, word: W.sheetFailed, message: BROADCAST_EXPIRED_MESSAGE, signature: outcome.signature });
          return;
        case "undecided": {
          const updated: PendingReclaim = { ...entry, signature: outcome.signature || entry.signature };
          setPending(updated);
          setPhase({ p: "failed", read: entry.read, word: W.sheetFailed, message: outcome.message, signature: updated.signature });
          return;
        }
      }
    } catch (e) {
      if (gen !== generation.current || abort.signal.aborted) return;
      // Unexpected exception after signing: keep pending so a second signing is never offered before expiry.
      setPending(entry);
      setPhase({ p: "failed", read: entry.read, word: W.sheetFailed, message: plain(e), signature: entry.signature });
    }
  }, [port, setPending]);

  /** Read both endpoints, decide, build and check. Returns the checked transaction or sets a block. */
  const check = useCallback(async (gen: number): Promise<Prepared | null> => {
    if (!port || !signer) return null;
    const live = () => gen === generation.current;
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
  }, [port, signer, multisig, index]);

  const start = useCallback(() => {
    const gen = ++generation.current;
    ready.current = null;
    if (pendingRef.current && port) {
      void settle(pendingRef.current, true, gen);
      return;
    }
    setPhase({ p: "checking" });
    void check(gen).then((r) => {
      if (!r || gen !== generation.current) return;
      ready.current = r;
      setPhase({ p: "ready", read: r.read });
    });
  }, [check, port, settle]);

  useEffect(() => {
    if (port && signer) start();
    return () => {
      generation.current++;
      broadcastAbort.current?.abort();
    };
  }, [port, signer, start]);

  /** Consume a single hold before any await. Never replace a reviewed intent silently. */
  const confirm = useCallback(async () => {
    const gen = generation.current;
    if (pendingRef.current) {
      await settle(pendingRef.current, true, gen);
      return;
    }
    const shown = ready.current;
    if (!shown || !port || !signer || !signTransaction) return;
    ready.current = null;
    setPhase({ p: "checking" });
    const r = await check(gen);
    if (!r || gen !== generation.current) return;
    if (!sameReclaim(shown.read, r.read)) {
      setPhase({ p: "blocked", block: { kind: "refused", message: CHANGE } });
      return;
    }
    const { read, prepared, bytes } = r;
    setPhase({ p: "wallet", read });
    let signed: Uint8Array;
    try {
      const out = await signTransaction(VersionedTransaction.deserialize(bytes));
      signed = out.serialize();
    } catch (e) {
      if (gen !== generation.current) return;
      setPhase({ p: "failed", read, word: W.sheetNotSent, message: walletClosed(e) ? W.sheetWalletClosed : plain(e) });
      return;
    }
    if (gen !== generation.current) return;
    const verified = verifySignedTransaction(bytes, signed, signer);
    if (!verified.ok) {
      setPhase({ p: "failed", read, word: W.sheetNotSent, message: verified.reason });
      return;
    }
    try {
      const finalRead = await port.read(multisig, index);
      if (gen !== generation.current) return;
      if (!sameReclaim(read, finalRead)) {
        setPhase({ p: "failed", read, word: W.sheetNotSent, message: finalRead.kind === "mismatch"
          ? "The endpoints disagree. Check the proposal again." : CHANGE });
        return;
      }
    } catch {
      if (gen === generation.current) setPhase({ p: "failed", read, word: W.sheetNotSent,
        message: "Couldn’t confirm the rent destination again. Check both endpoints and retry." });
      return;
    }
    const signedB64 = b64(signed);
    const signature = verified.signature;
    const entry: PendingReclaim = {
      read,
      signedB64,
      signature,
      lastValidBlockHeight: prepared.lastValidBlockHeight,
    };
    setPending(entry);
    await settle(entry, false, gen);
  }, [port, signer, multisig, index, signTransaction, check, setPending, settle]);

  /** "Back" from the wallet step, and "Try again" after a failure. While undecided, re-checks the same signature. */
  const retry = useCallback(() => {
    if (pendingRef.current && port) {
      const gen = ++generation.current;
      void settle(pendingRef.current, true, gen);
      return;
    }
    start();
  }, [port, settle, start]);

  return { phase, confirm, retry };
}
