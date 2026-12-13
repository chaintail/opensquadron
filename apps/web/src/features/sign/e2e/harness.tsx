import "../../../data/live/runtime.ts";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { createFixtureProvider } from "../../../data/fixture/index.ts";
import { installSigningNetwork } from "../../../../e2e/support/signingNetwork.ts";
import { localWorld } from "../fixture/world.ts";

installSigningNetwork();
const at = new URLSearchParams(window.location.search).get("at");
if (!at?.startsWith("/s/")) throw new Error("Missing signing path");
if (new URLSearchParams(location.search).has("probeSession")) {
  const { chain } = localWorld();
  const send = chain.send.bind(chain);
  const status = chain.getSignatureStatuses.bind(chain);
  const probe = { sends: 0, checks: 0, pauseStatus: false };
  Object.assign(window, { __chainProbe: probe });
  chain.send = tx => {
    probe.sends++;
    return send(tx);
  };
  chain.getSignatureStatuses = async keys => {
    probe.checks++;
    if (probe.pauseStatus) await new Promise<void>(resolve => addEventListener("release-status", () => resolve(), { once: true }));
    return status(keys);
  };
}
if (new URLSearchParams(location.search).has("holdReads")) {
  const { provider } = localWorld();
  const read = provider.read.bind(provider);
  let fail = true;
  const gate = new Promise<void>(resolve => addEventListener("fail-sign-read", () => resolve(), { once: true }));
  addEventListener("resume-sign-read", () => { fail = false; }, { once: true });
  provider.read = async (name, params, context) => {
    if (name === "useProposal" || name === "useSquadron") {
      await gate;
      if (fail) throw new Error("Neither endpoint answered.");
    }
    return read(name, params, context);
  };
}
history.replaceState(null, "", at);
createRoot(document.getElementById("root")!).render(<App dataProvider={createFixtureProvider()} />);
