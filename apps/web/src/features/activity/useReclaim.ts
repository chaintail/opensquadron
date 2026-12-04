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
import { TX_REFUSAL_MESSAGES } from "@opensquadron/txcheck";
import type { BlockedReason } from "./model.ts";
import { checkBeforeWallet, payerSigned, sameMessage } from "./reclaim.ts";
import type { ReclaimPort, ReclaimRead } from "./reclaim.ts";
import { W } from "./words.ts";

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

/** A prepared transaction older than this is built and checked again before the wallet opens. */
const FRESH_MS = 20_000;

interface Prepared {
  read: ReclaimRead;
  prepared: PreparedTx;
  bytes: Uint8Array;
  at: number;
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
  const text = e instanceof Error ? e.message : String(e);
  return text.length > 140 ? `${text.slice(0, 137)}…` : text;
}

export function useReclaim({ port, multisig, index, signer, signTransaction, onSettled }: FlowInput) {
  const [phase, setPhase] = useState<Phase>({ p: "checking" });
  const generation = useRef(0);
  const ready = useRef<Prepared | null>(null);
  const settled = useRef(onSettled);
  settled.current = onSettled;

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
    return { read, prepared, bytes: verdict.bytes, at: Date.now() };
  }, [port, signer, multisig, index]);

  const start = useCallback(() => {
    const gen = ++generation.current;
    ready.current = null;
    setPhase({ p: "checking" });
    void check(gen).then((r) => {
      if (!r || gen !== generation.current) return;
      ready.current = r;
      setPhase({ p: "ready", read: r.read });
    });
  }, [check]);

  useEffect(() => {
    if (port && signer) start();
    return () => {
      generation.current++;
    };
  }, [port, signer, start]);

  /** The hold completed: re-check if the build has aged, then open the wallet. */
  const confirm = useCallback(async () => {
    const gen = generation.current;
    let r = ready.current;
    if (!r || !port || !signTransaction) return;
    if (Date.now() - r.at > FRESH_MS) {
      r = await check(gen);
      if (!r || gen !== generation.current) return;
      ready.current = r;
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
    if (!sameMessage(bytes, signed) || !payerSigned(signed)) {
      setPhase({ p: "failed", read, word: W.sheetNotSent, message: TX_REFUSAL_MESSAGES.declarationMismatch });
      return;
    }
    let signature: Sig;
    try {
      signature = await port.send(b64(signed));
    } catch (e) {
      if (gen === generation.current) setPhase({ p: "failed", read, word: W.sheetNotSent, message: plain(e) });
      return;
    }
    setPhase({ p: "sending", read, signature });
    try {
      const status = await port.confirm(signature, prepared.lastValidBlockHeight);
      if (gen !== generation.current) return;
      if (status.err) {
        setPhase({ p: "failed", read, word: W.sheetFailed, message: W.sheetNetworkRefused, signature });
        return;
      }
    } catch (e) {
      if (gen === generation.current) setPhase({ p: "failed", read, word: W.sheetFailed, message: plain(e), signature });
      return;
    }
    setPhase({ p: "done", read, signature });
    settled.current?.();
  }, [port, signTransaction, check]);

  /** "Back" from the wallet step, and "Try again" after a failure. */
  const retry = useCallback(() => start(), [start]);

  return { phase, confirm, retry };
}
