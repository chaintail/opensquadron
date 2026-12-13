/**
 * The creation fee for the screen: read from ProgramConfig on both endpoints when the device's chain
 * is ready, kept when a later read fails (the screen then says it is the last read), and retried on
 * request. The fee is read again at build time, and again when the page comes back to the front; this one is what the form shows beforehand.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { isEndpointBehindError, useBehindRecheck } from "../../data/live/index.ts";
import { EndpointMismatchError, readCreationFee } from "./engine.ts";
import type { DeviceRpc, Fee } from "./engine.ts";

const REFRESH_MS = 60_000;

export type FeeState =
  | { state: "loading" }
  | { state: "refreshing"; fee: Fee }
  | { state: "ready"; fee: Fee }
  | { state: "stale"; fee: Fee }
  | { state: "error"; endpoints: boolean; error?: unknown };

export function useFee(rpc: DeviceRpc | null): { fee: FeeState; retry: () => void } {
  const [read, setRead] = useState<{ rpc: DeviceRpc; round: number; result: FeeState; behind: boolean }>();
  const last = useRef<{ rpc: DeviceRpc; fee: Fee } | null>(null);
  const [round, setRound] = useState(0);
  const retry = useCallback(() => setRound(r => r + 1), []);
  const current = read?.rpc === rpc ? read : undefined;
  const fee: FeeState = current?.round === round ? current.result
    : current && "fee" in current.result ? { state: "refreshing", fee: current.result.fee } : { state: "loading" };
  useBehindRecheck(current?.round === round && current.behind, retry);
  useEffect(() => {
    if (last.current?.rpc !== rpc) last.current = null;
    if (rpc === null) return;
    const previous = last.current?.fee;
    const controller = new AbortController();
    const { signal } = controller;
    const fail = (error?: unknown) => {
      if (signal.aborted) return;
      controller.abort();
      window.clearTimeout(timeout);
      const behind = isEndpointBehindError(error);
      const result: FeeState = previous ? { state: "stale", fee: previous }
        : behind ? { state: "loading" } : { state: "error", endpoints: error instanceof EndpointMismatchError, error };
      setRead({ rpc, round, result, behind });
    };
    const timeout = window.setTimeout(fail, 15_000);
    // A superseded mount must not consume the first answer. Only the live
    // effect sends a request, including after Suspense or StrictMode replay.
    queueMicrotask(() => {
      if (signal.aborted) return;
      void readCreationFee(rpc, previous?.slot, signal).then(value => {
        if (signal.aborted) return;
        window.clearTimeout(timeout);
        last.current = { rpc, fee: value };
        setRead({ rpc, round, result: { state: "ready", fee: value }, behind: false });
      }, fail);
    });
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [rpc, round]);
  // A device that comes back to the page, or a minute that passes, reads again.
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === "visible") retry();
    };
    document.addEventListener("visibilitychange", again);
    const timer = window.setInterval(again, REFRESH_MS);
    return () => {
      document.removeEventListener("visibilitychange", again);
      window.clearInterval(timer);
    };
  }, [retry]);
  return { fee, retry };
}
