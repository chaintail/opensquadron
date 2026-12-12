/**
 * The creation fee for the screen: read from ProgramConfig on both endpoints when the device's chain
 * is ready, kept when a later read fails (the screen then says it is the last read), and retried on
 * request. The fee is read again at build time, and again when the page comes back to the front; this one is what the form shows beforehand.
 */
import { useCallback, useEffect, useState } from "react";
import { isEndpointBehindError, useBehindRecheck } from "../../data/live/index.ts";
import { EndpointMismatchError, readCreationFee } from "./engine.ts";
import type { DeviceRpc, Fee } from "./engine.ts";

const REFRESH_MS = 60_000;

export type FeeState =
  | { state: "loading" }
  | { state: "ready"; fee: Fee }
  | { state: "stale"; fee: Fee }
  | { state: "error"; endpoints: boolean; error?: unknown };

export function useFee(rpc: DeviceRpc | null): { fee: FeeState; retry: () => void } {
  const [fee, setFee] = useState<FeeState>({ state: "loading" });
  const [behind, setBehind] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (rpc === null) return;
    let live = true;
    const timeout = window.setTimeout(() => {
      live = false;
      setBehind(false);
      setFee((was) => was.state === "ready" || was.state === "stale"
        ? { state: "stale", fee: was.fee } : { state: "error", endpoints: false });
    }, 15_000);
    void readCreationFee(rpc).then(
      (read) => {
        if (!live) return;
        window.clearTimeout(timeout);
        setBehind(false);
        setFee({ state: "ready", fee: read });
      },
      (error: unknown) => {
        if (!live) return;
        window.clearTimeout(timeout);
        if (isEndpointBehindError(error)) {
          setBehind(true);
          setFee((was) => (was.state === "ready" || was.state === "stale" ? { state: "stale", fee: was.fee } : { state: "loading" }));
          return;
        }
        setBehind(false);
        setFee((was) => (was.state === "ready" || was.state === "stale" ? { state: "stale", fee: was.fee } : { state: "error", endpoints: error instanceof EndpointMismatchError, error }));
      },
    );
    return () => {
      live = false;
      window.clearTimeout(timeout);
    };
  }, [rpc, round]);
  useBehindRecheck(behind && rpc !== null, () => setRound((r) => r + 1));
  // A device that comes back to the page, or a minute that passes, reads again.
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === "visible") setRound((r) => r + 1);
    };
    document.addEventListener("visibilitychange", again);
    const timer = window.setInterval(again, REFRESH_MS);
    return () => {
      document.removeEventListener("visibilitychange", again);
      window.clearInterval(timer);
    };
  }, []);
  const retry = useCallback(() => {
    setBehind(false);
    setFee((was) => (was.state === "error" ? { state: "loading" } : was));
    setRound((r) => r + 1);
  }, []);
  return { fee, retry };
}
