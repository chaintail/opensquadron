import { useLayoutEffect, useRef, useState } from "react";
import { useWallet, type WalletContextState } from "@solana/wallet-adapter-react";
import type { SigningInput } from "./signingAccess.ts";

type Signer = NonNullable<WalletContextState["signTransaction"]>;
type Sign = <T extends SigningInput>(tx: T, active?: () => boolean) => Promise<T>;
const sessions = new WeakMap<Signer, { sign: Sign; current: () => boolean }>();

/** Only the transaction boundary associates a callback with a live session. */
export function sessionSigner(sign: Sign, current: () => boolean): Signer {
  const callback: Signer = tx => sign(tx);
  sessions.set(callback, { sign, current });
  return callback;
}

/** Capture when starting a review on a longer-lived screen. The caller owns
 * the attempt and retires it on dismissal, replacement and unmount. */
export function captureReviewSigner(signTransaction: Signer | undefined, isOpen: () => boolean) {
  const session = signTransaction && sessions.get(signTransaction);
  const sign: Signer | undefined = session && (tx => session.sign(tx, isOpen));
  return {
    signTransaction: sign,
    current: () => isOpen() && session?.current() === true,
  };
}

/** Mount once per review. The initial callback cannot be exchanged for a new
 * one after a wallet change, even if the original address returns immediately.
 * Keep receipt checks independent of this pre-submission guard. */
export function useReviewSigner() {
  const { signTransaction } = useWallet();
  const mounted = useRef(true);
  const [review] = useState(() => captureReviewSigner(signTransaction, () => mounted.current));
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return review;
}
