/**
 * The signed intent is frozen when review opens. A changed wallet, network, quote, signature
 * or decoded configuration invalidates the attempt. Before broadcast we persist only the
 * identifiers a fresh tab needs to reconcile the transaction without building another one.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWallet } from "@solana/wallet-adapter-react";
import type { CreateSquadronArgs } from "@opensquadron/contracts";
import { Button, Sheet, shortKey } from "@opensquadron/ui-web";
import { useReviewSigner } from "../../app/reviewSigner.ts";
import { bindTransactionGuard } from "../../app/transactionGuard.ts";
import { loadSettings, useSettings } from "../../app/SettingsProvider.tsx";
import { sameConnection, SigningNetworkError, verifySigningNetwork } from "../../app/cluster.ts";
import { BEHIND_RECHECK_DELAYS_MS, isEndpointBehindError } from "../../data/live/index.ts";
import type { ChainState } from "./chain.ts";
import { carriesSquadron, CreateStop, EndpointMismatchError, prepareCreation, signedWire, toBase64, toTransaction } from "./engine.ts";
import type { Prepared } from "./engine.ts";
import type { FeeState } from "./useFee.ts";
import { quoteCreation } from "./quote.ts";
import type { Quote } from "./quote.ts";
import { claimReceipt, clearReceipt, loadReceipt, reconcile, sameReceipt } from "./recovery.ts";
import type { CreationReceipt } from "./recovery.ts";
import { Review } from "./Review.tsx";
import { CREATE_EXPIRED_MESSAGE, signatureOf } from "./send.ts";
import { ADDED, WORDS } from "./words.ts";

type Phase =
  | { at: "preparing" | "checking" | "wallet" | "sending" }
  | { at: "ready"; value: Prepared; quote: Quote }
  | { at: "stopped" | "failed"; message: string };

function failure(error: unknown) {
  if (error instanceof EndpointMismatchError) return ADDED.endpointsDisagree;
  if (error instanceof SigningNetworkError) return error.message;
  if (error instanceof CreateStop) return {
    unfunded: ADDED.unfunded, tooLarge: ADDED.tooLarge, failed: ADDED.feeFailedFix,
    invalid: ADDED.notCarried, changed: "The cost or your balance changed. Review the new amounts before signing.",
    expired: "This quote expired. Review a fresh transaction before signing.",
    simulation: "The network couldn’t simulate this creation. Check your wallet balance and try again.",
  }[error.code];
  return ADDED.feeFailedFix;
}

type Ready = Extract<ChainState, { status: "ready" }>;
export function SignSheet(props: {
  onClose: () => void;
  chain: Ready;
  args: CreateSquadronArgs;
  label: string;
  onCreated: (receipt: CreationReceipt) => void;
  onRecorded: (receipt: CreationReceipt | null) => void;
  estimate: FeeState;
  onFeeChange: (refresh: boolean) => void;
  onInterruption: (message: string) => void;
}) {
  const wallet = useWallet();
  const review = useReviewSigner();
  const { settings } = useSettings();
  const [frozen] = useState(() => ({ ...props, settings, adapter: wallet.wallet?.adapter }));
  const { args, adapter, chain, label } = frozen;
  const { rpc, endpoints, broadcast } = chain;
  const walletName = adapter?.name ?? "Wallet";
  const [phase, setPhase] = useState<Phase>({ at: "preparing" });
  const generation = useRef(0);
  const sending = useRef<AbortController | null>(null);
  const reserved = useRef<CreationReceipt | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const working = useRef(false);
  const estimate = frozen.estimate.state === "ready" ? frozen.estimate.fee : null;
  const pendingFee = props.estimate.state === "refreshing";
  const feeSlot = useRef(estimate?.slot ?? 0);
  const stop = useCallback(() => {
    generation.current++;
    clearTimeout(timer.current);
    sending.current?.abort();
    // A reservation has not yet left the device. A released request always
    // keeps its original receipt for a separate status check.
    if (reserved.current) clearReceipt(reserved.current);
    reserved.current = null;
  }, []);
  const close = useCallback(() => {
    stop();
    frozen.onClose();
  }, [stop, frozen]);
  const interrupted = useCallback(() => {
    if (!sending.current) frozen.onInterruption(review.signTransaction
      ? "Your wallet session changed. Review the squadron again before signing."
      : "Connect a wallet that supports signing. Review the squadron again.");
    close();
  }, [review, frozen, close]);
  useLayoutEffect(() => {
    window.addEventListener("pagehide", close);
    return () => { window.removeEventListener("pagehide", close); stop(); };
  }, [stop, close]);
  useLayoutEffect(() => {
    if (!review.current()) { interrupted(); return; }
    if (wallet.wallet?.adapter !== adapter || !wallet.connected || wallet.disconnecting ||
      wallet.publicKey?.toBase58() !== args.creator || !sameConnection(settings, frozen.settings) || props.chain !== chain) close();
  }, [wallet, adapter, args.creator, settings, frozen.settings, props.chain, chain, close, review, interrupted]);

  // A failed or changed form estimate cannot leave an old hold active. Once
  // the wallet opens, the independent post-wallet quote still gates broadcast.
  useLayoutEffect(() => {
    if (props.estimate.state === "ready") feeSlot.current = Math.max(feeSlot.current, props.estimate.fee.slot);
    if (phase.at === "wallet" || phase.at === "sending") return;
    if (pendingFee && phase.at !== "checking") return;
    if (!estimate || props.estimate.state !== "ready") { close(); return; }
    if (props.estimate.fee.lamports !== estimate.lamports) {
      close();
      frozen.onFeeChange(false);
    }
  }, [phase.at, pendingFee, estimate, props.estimate, frozen, close]);

  const current = useCallback((mine: number) => {
    if (mine !== generation.current) return false;
    if (!review.current()) { interrupted(); return false; }
    if (adapter?.connected && adapter.publicKey?.toBase58() === args.creator && sameConnection(frozen.settings, loadSettings())) return true;
    close();
    return false;
  }, [adapter, args.creator, frozen, close, review, interrupted]);

  const prepare = useCallback(async (attempt = 0) => {
    if (!review.current()) return;
    clearTimeout(timer.current);
    const mine = ++generation.current;
    working.current = false;
    setPhase({ at: "preparing" });
    const owner = { creator: args.creator, network: frozen.settings.network };
    if (!estimate || loadReceipt(owner) !== null) { close(); return; }
    try {
      const made = await prepareCreation(rpc, args);
      if (!current(mine)) return;
      if (!made.ok || !carriesSquadron(made.value.checked, args, made.value.multisig)) {
        setPhase({ at: "stopped", message: made.ok ? ADDED.notCarried : made.refusal.message });
        return;
      }
      const quote = await quoteCreation(rpc, endpoints, made.value, undefined, feeSlot.current);
      if (!current(mine)) return;
      if (quote.fee.lamports !== estimate.lamports) {
        close();
        frozen.onFeeChange(true);
        return;
      }
      feeSlot.current = Math.max(feeSlot.current, quote.fee.slot);
      setPhase({ at: "ready", value: made.value, quote });
    } catch (error) {
      if (!current(mine)) return;
      if (isEndpointBehindError(error) && attempt < BEHIND_RECHECK_DELAYS_MS.length) {
        timer.current = setTimeout(() => { if (current(mine)) void prepare(attempt + 1); }, BEHIND_RECHECK_DELAYS_MS[attempt]);
      } else setPhase({ at: "stopped", message: failure(error) });
    }
  }, [rpc, endpoints, args, estimate, frozen, close, current, review]);

  useEffect(() => {
    let live = true;
    queueMicrotask(() => { if (live) void prepare(); });
    return () => { live = false; };
  }, [prepare]);

  async function sign(value: Prepared, quote: Quote) {
    if (working.current || !review.current()) return;
    working.current = true;
    const mine = ++generation.current;
    const owner = { creator: args.creator, network: frozen.settings.network };
    const fresh = async () => {
      const valid = (broadcast?.checkBlockhashExpiry ?? rpc.checkBlockhashExpiry?.bind(rpc));
      if (!valid) throw new EndpointMismatchError();
      const state = await valid(value.prepared.lastValidBlockHeight);
      if (state.state === "expired") throw new CreateStop("expired", "Blockhash expired.");
      if (state.state !== "valid") throw new EndpointMismatchError();
      if (!current(mine)) return false;
      const latest = await quoteCreation(rpc, endpoints, value, quote, feeSlot.current);
      feeSlot.current = Math.max(feeSlot.current, latest.fee.slot);
      if (!current(mine)) return false;
      if (loadReceipt(owner) !== null) { close(); return false; }
      return true;
    };
    try {
      setPhase({ at: "checking" });
      if (!await fresh()) return;
      if (!review.signTransaction) { setPhase({ at: "failed", message: "This wallet can’t sign the transaction." }); return; }
      setPhase({ at: "wallet" });
      let response;
      try {
        const tx = bindTransactionGuard(toTransaction(value.prepared), () => current(mine) && loadReceipt(owner) === null);
        response = await review.signTransaction(tx);
      } catch (error) {
        if (current(mine)) setPhase({ at: "failed", message: error instanceof SigningNetworkError ? error.message : WORDS.walletRefused(walletName) });
        return;
      }
      if (!current(mine)) return;
      const signed = signedWire(value, response);
      const signature = signed && signatureOf(signed);
      if (!signed || !signature) { setPhase({ at: "failed", message: ADDED.walletChanged }); return; }
      setPhase({ at: "checking" });
      // A wallet can keep the prompt open for minutes. Recheck the same unsigned message,
      // never disclosing the signed bytes to simulations or sending an expired transaction.
      await verifySigningNetwork(frozen.settings);
      if (!current(mine) || !await fresh()) return;
      const receipt: CreationReceipt = {
        ...owner, multisig: value.multisig, createKey: value.prepared.requiredSigners[1]!,
        lastValidBlockHeight: value.prepared.lastValidBlockHeight, slot: quote.fee.slot, signature, label,
      };
      if (!await claimReceipt(receipt, () => current(mine), () => { reserved.current = receipt; })) {
        if (!current(mine)) return;
        if (loadReceipt(owner)) close();
        else setPhase({ at: "failed", message: ADDED.cannotSave });
        return;
      }
      if (!current(mine)) return;
      if (!sameReceipt(loadReceipt(owner), receipt)) { close(); return; }
      frozen.onRecorded(receipt);
      setPhase({ at: "sending" });
      const abort = new AbortController();
      sending.current = abort;
      reserved.current = null;
      const result = await reconcile(receipt, {
        rpc, endpoints, checkBlockhashExpiry: broadcast?.checkBlockhashExpiry, signal: abort.signal,
      }, toBase64(signed));
      if (!current(mine) || abort.signal.aborted) return;
      if (result.kind === "undecided") { close(); return; }
      // Losing either provider after broadcast leaves the saved receipt pending.
      try { await verifySigningNetwork(frozen.settings); }
      catch { if (current(mine)) close(); return; }
      if (!current(mine) || abort.signal.aborted) return;
      if (!sameReceipt(loadReceipt(owner), receipt)) { close(); return; }
      if (result.kind === "confirmed") { frozen.onCreated(receipt); return; }
      if (!clearReceipt(receipt)) { close(); return; }
      sending.current = null;
      frozen.onRecorded(null);
      const message = result.kind === "expired" ? CREATE_EXPIRED_MESSAGE
        : result.kind === "failed" ? "Creation failed on chain. The network fee may still apply."
        : "Both providers declined the transaction. Review your balance and settings.";
      setPhase({ at: "failed", message });
    } catch (error) {
      if (current(mine)) setPhase({ at: "failed", message: failure(error) });
    }
  }

  const problem = phase.at === "failed" || phase.at === "stopped" ? phase : null;
  return (
    <Sheet open onClose={close} label="Review squadron" title="Review squadron" meta={phase.at === "ready" ? shortKey(phase.value.multisig) : undefined} testId="s04-sign">
      {phase.at === "preparing" && <div className="s04-status" role="status" data-testid="s04-sign-preparing">Checking the members and costs with both providers…</div>}
      {phase.at === "ready" && pendingFee && <p role="status">Checking the latest fee before you can sign…</p>}
      {phase.at === "ready" && !pendingFee && <Review value={phase.value} quote={phase.quote} network={frozen.settings.network}
        walletName={walletName} onConfirm={() => void sign(phase.value, phase.quote)} />}
      {phase.at === "checking" && <div className="s04-status" role="status">Checking the latest cost and wallet balance…</div>}
      {phase.at === "wallet" && <div className="s04-status" role="status" data-testid="s04-sign-wallet">{ADDED.confirmInWallet(walletName)}. Closing this review cancels the request here.</div>}
      {phase.at === "sending" && <>
        <div className="s04-status" role="status" data-testid="s04-sign-sending">Waiting for both providers to confirm. You can check again without signing.</div>
        <Button wide onClick={close}>Check later</Button>
      </>}
      {problem && <>
        <div className="os-block s04-failed" role="alert" data-testid={`s04-sign-${problem.at}`}>{problem.message}</div>
        <Button tone="primary" wide className="s04-retry" onClick={() => void prepare()} testId="s04-sign-retry">{WORDS.tryAgain}</Button>
      </>}
    </Sheet>
  );
}
