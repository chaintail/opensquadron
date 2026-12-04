/**
 * The sheet's states, in place: checking, ready (or a block in place of the hold), wallet,
 * sending, result. Nothing reaches the wallet unless the two-endpoint read matched, the action is
 * open to this key, the transaction was built here and `verifyPrepared` accepted it against the
 * intent of what the sheet showed. The wallet's bytes are compared with the checked ones before
 * anything is sent.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { VersionedTransaction } from "@solana/web3.js";
import type { Address, PreparedTx, Sig, U64 } from "@opensquadron/contracts";
import { TX_REFUSAL_MESSAGES } from "@opensquadron/txcheck";
import { PrepareError } from "./engine.ts";
import type { SheetAction, SignEngine, SigningRead } from "./engine.ts";
import { checkBeforeWallet, payerSigned, sameMessage } from "./intent.ts";
import type { Shown } from "./intent.ts";
import { blockFor, sameShown } from "./model.ts";
import type { Block } from "./model.ts";

export type Phase =
  | { p: "checking"; read?: SigningRead }
  | { p: "error"; message: string }
  | { p: "blocked"; read?: SigningRead; block: Block }
  /** `changed`: a fresh read before the wallet differed from what was shown; it is shown now instead. */
  | { p: "ready"; read: SigningRead; changed?: boolean }
  | { p: "wallet"; read: SigningRead }
  | { p: "sending"; read: SigningRead; signature: Sig }
  | { p: "done"; read: SigningRead; signature: Sig; at: number; after?: SigningRead }
  | { p: "failed"; read: SigningRead; word: "Not sent" | "Failed"; message: string; signature?: Sig };

export const WALLET_CLOSED = "The wallet closed before signing.";
export const NETWORK_REFUSED = "The network refused the transaction.";
/** A prepared transaction older than this is built and checked again before the wallet opens. */
const FRESH_MS = 20_000;

interface Prepared {
  read: SigningRead;
  prepared: PreparedTx;
  bytes: Uint8Array;
  at: number;
}

export type SignTransaction = (tx: VersionedTransaction) => Promise<VersionedTransaction>;

export interface FlowInput {
  engine: SignEngine | null;
  multisig: Address;
  index: U64;
  action: SheetAction;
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

export function useSignFlow({ engine, multisig, index, action, signer, signTransaction, onSettled }: FlowInput) {
  const [phase, setPhase] = useState<Phase>({ p: "checking" });
  const generation = useRef(0);
  const ready = useRef<Prepared | null>(null);
  const settled = useRef(onSettled);
  settled.current = onSettled;

  /** Read both endpoints, decide, build and check. Returns the checked transaction or sets a block. */
  const check = useCallback(async (gen: number): Promise<Prepared | null> => {
    if (!engine || !signer) return null;
    const live = () => gen === generation.current;
    let read: SigningRead;
    try {
      const r = await engine.read(multisig, index);
      if (!live()) return null;
      if (r.kind === "mismatch") {
        setPhase({ p: "blocked", block: { kind: "endpoints" } });
        return null;
      }
      read = r;
    } catch (e) {
      if (live()) setPhase({ p: "error", message: plain(e) });
      return null;
    }
    const block = blockFor(action, read, signer, Date.now());
    if (block) {
      setPhase({ p: "blocked", read, block });
      return null;
    }
    let prepared: PreparedTx;
    try {
      prepared = await engine.prepare(action, read, signer);
    } catch (e) {
      if (!live()) return null;
      if (e instanceof PrepareError) {
        const f = e.failure;
        if (f.kind === "mismatch") setPhase({ p: "blocked", read, block: { kind: "endpoints" } });
        else if (f.kind === "executeCheck") setPhase({ p: "blocked", read, block: { kind: "executeCheck" } });
        else if (f.kind === "locked") setPhase({ p: "blocked", read, block: { kind: "locked", releaseAt: f.releaseAt - read.chainNow + read.readAt } });
        else setPhase({ p: "error", message: f.message });
      } else setPhase({ p: "error", message: plain(e) });
      return null;
    }
    if (!live()) return null;
    // The intent: only what this sheet showed. The route's multisig and index, the vault from the
    // device read, and the payload whose decode is on screen.
    const shown: Shown = { action, multisig, index, vaultIndex: read.vaultIndex, payload: read.payload };
    const verdict = checkBeforeWallet(prepared, signer, shown, read.transactionAccount);
    if (!verdict.ok) {
      setPhase({ p: "blocked", read, block: { kind: "refused", message: verdict.refusal.message } });
      return null;
    }
    return { read, prepared, bytes: verdict.bytes, at: Date.now() };
  }, [engine, signer, multisig, index, action]);

  const start = useCallback(() => {
    const gen = ++generation.current;
    ready.current = null;
    setPhase((p) => ({ p: "checking", read: "read" in p ? p.read : undefined }));
    void check(gen).then((r) => {
      if (!r || gen !== generation.current) return;
      ready.current = r;
      setPhase({ p: "ready", read: r.read });
    });
  }, [check]);

  useEffect(() => {
    if (engine && signer) start();
    return () => {
      generation.current++;
    };
  }, [engine, signer, start]);

  /** The hold completed: re-check if the build has aged, then open the wallet. */
  const confirm = useCallback(async () => {
    const gen = generation.current;
    let r = ready.current;
    if (!r || !engine || !signTransaction) return;
    if (Date.now() - r.at > FRESH_MS) {
      const shown = r.read;
      r = await check(gen);
      if (!r || gen !== generation.current) return;
      ready.current = r;
      // The person confirmed what the sheet showed. If the fresh read shows anything else, the
      // sheet shows it now, any acknowledgement starts over, and the wallet stays closed.
      if (!sameShown(shown, r.read)) {
        setPhase({ p: "ready", read: r.read, changed: true });
        return;
      }
    }
    const { read, prepared, bytes } = r;
    setPhase({ p: "wallet", read });
    let signed: Uint8Array;
    try {
      const out = await signTransaction(VersionedTransaction.deserialize(bytes));
      signed = out.serialize();
    } catch (e) {
      if (gen !== generation.current) return;
      setPhase({ p: "failed", read, word: "Not sent", message: walletClosed(e) ? WALLET_CLOSED : plain(e) });
      return;
    }
    if (gen !== generation.current) return;
    if (!sameMessage(bytes, signed) || !payerSigned(signed)) {
      setPhase({ p: "failed", read, word: "Not sent", message: TX_REFUSAL_MESSAGES.declarationMismatch });
      return;
    }
    let signature: Sig;
    try {
      signature = await engine.send(b64(signed));
    } catch (e) {
      if (gen === generation.current) setPhase({ p: "failed", read, word: "Not sent", message: plain(e) });
      return;
    }
    setPhase({ p: "sending", read, signature });
    try {
      const status = await engine.confirm(signature, prepared.lastValidBlockHeight);
      if (gen !== generation.current) return;
      if (status.err) {
        setPhase({ p: "failed", read, word: "Failed", message: NETWORK_REFUSED, signature });
        settled.current?.();
        return;
      }
    } catch (e) {
      if (gen === generation.current) setPhase({ p: "failed", read, word: "Failed", message: plain(e), signature });
      return;
    }
    const at = Date.now();
    setPhase({ p: "done", read, signature, at });
    settled.current?.();
    try {
      const after = await engine.read(multisig, index);
      if (gen === generation.current && after.kind === "read") setPhase({ p: "done", read, signature, at, after });
    } catch {
      // The result stands; the formation keeps the count it had.
    }
  }, [engine, signTransaction, check, multisig, index]);

  /** "Back" from the wallet step, and "Try again" after a failure. */
  const retry = useCallback(() => start(), [start]);

  return { phase, confirm, retry };
}
