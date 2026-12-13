/**
 * React binding for the S11 signing flow (`flow.ts`). Keeps the sheet's states in place across
 * checking, ready/blocked, wallet, sending, unsettled, and settled outcomes.
 */
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createSignFlowController } from "./flow.ts";
import type { FlowInput, Phase, SignFlowController, SignTransaction } from "./flow.ts";

export { NETWORK_REFUSED, TRANSACTION_EXPIRED, WALLET_CLOSED } from "./flow.ts";
export type { FlowInput, Phase, SignTransaction };

export function useSignFlow({ engine, recovery, multisig, index, action, signer, signTransaction, reviewCurrent, beforeWallet, grantReview, validateSwap, onSettled }: FlowInput) {
  const [phase, setPhase] = useState<Phase>({ p: "checking" });
  const guard = useRef(beforeWallet);
  useLayoutEffect(() => { guard.current = beforeWallet; }, [beforeWallet]);
  const grants = useRef(grantReview);
  useLayoutEffect(() => { grants.current = grantReview; }, [grantReview]);
  const swap = useRef(validateSwap);
  useLayoutEffect(() => { swap.current = validateSwap; }, [validateSwap]);
  const settled = useRef(onSettled);
  settled.current = onSettled;
  const controller = useRef<SignFlowController | null>(null);

  useLayoutEffect(() => {
    const ctrl = createSignFlowController({
      engine,
      ...(recovery ? { recovery } : {}),
      multisig,
      index,
      action,
      signer,
      signTransaction,
      ...(reviewCurrent && { reviewCurrent }),
      beforeWallet: read => guard.current?.(read) ?? true,
      grantReview: read => grants.current?.(read) ?? null,
      validateSwap: read => swap.current?.(read) ?? Promise.resolve(false),
      onSettled: () => settled.current?.(),
      onPhase: setPhase,
    });
    controller.current = ctrl;
    if (engine && signer) void ctrl.start();
    return () => {
      ctrl.dispose();
      if (controller.current === ctrl) controller.current = null;
    };
  }, [engine, recovery, multisig, index, action, signer, signTransaction, reviewCurrent]);

  const confirm = useCallback(async () => {
    await controller.current?.confirm();
  }, []);

  const retry = useCallback(() => {
    void controller.current?.retry();
  }, []);

  const continueMemoryOnly = useCallback(() => {
    void controller.current?.continueMemoryOnly();
  }, []);

  return { phase, confirm, retry, continueMemoryOnly };
}
