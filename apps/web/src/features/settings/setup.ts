import type { Identity, PairResult } from "../../app/index.ts";
import type { MemberSession } from "../connect/MemberSessionProvider.tsx";
import type { MemberOff } from "../connect/memberSession.ts";
import { compareProbes } from "./probe.ts";
import type { Probe } from "./probe.ts";

export type Topic = "access" | "rpc" | "server";
export type HelpPage = Topic | "setup";

/** A link may select one explanation. It never supplies a URL, address or operation. */
export function readHelp(search: string): HelpPage | null {
  const topics = new URLSearchParams(search).getAll("help");
  const topic = topics[0];
  if (topics.length !== 1) return null;
  return topic === "setup" || topic === "access" || topic === "rpc" || topic === "server" ? topic : null;
}

type Guidance = { status: string; detail: string };

export function walletHelp(mode: Identity["mode"]): Guidance & { action: string } {
  if (mode === "wallet") return {
    status: "Wallet connected",
    detail: "This is the account your wallet will use. Check Members in each squadron to see whether you can propose, vote or execute.",
    action: "Manage wallet",
  };
  if (mode === "watch") return {
    status: "Watch only",
    detail: "You can view balances and proposals for this address. To take action, connect a wallet that has permission in the squadron.",
    action: "Connect a wallet",
  };
  return {
    status: "No wallet connected",
    detail: "Watch a public address to read balances and proposals. Connect your own wallet to act within the permissions each squadron gives you.",
    action: "Connect or watch",
  };
}

export function serviceOff(reason: MemberOff | undefined): Guidance {
  if (reason === "custom") return {
    status: "Custom server · Sign-in off",
    detail: "A custom server can provide public data. For member sign-in, use this app’s own server or the one its operator set up.",
  };
  if (reason === "insecure") return {
    status: "Secure connection needed",
    detail: "For member sign-in, open your trusted app over HTTPS and use its HTTPS server.",
  };
  return {
    status: "No server set",
    detail: "You can read public accounts through RPC. Ask your squadron which OpenSquadron app and server it uses before adding a server.",
  };
}

export function serviceHelp(session: Pick<MemberSession, "state" | "reason">, pair: PairResult): Guidance {
  if (session.state === "off") return serviceOff(session.reason);
  if (session.state === "disconnected") return {
    status: "Wallet needed",
    detail: "Connect a member wallet. Sign in from the feature you want to use by reviewing a separate wallet message.",
  };
  if (session.state === "unsupported") return {
    status: "Message signing unavailable",
    detail: "Use a member wallet that supports message signing. Connecting alone does not sign you in.",
  };
  if (!pair.ok) return {
    status: "RPC setup needed",
    detail: "Member sign-in needs two independent RPC providers on the selected network. Set up the pair before signing in.",
  };
  if (session.state === "active") return {
    status: "Signed in",
    detail: "This session is tied to your current wallet and connection. Changing either ends it. Each squadron still checks your permissions.",
  };
  if (session.state === "review" || session.state === "signing") return {
    status: "Sign-in pending",
    detail: "Finish or cancel the current sign-in request before starting another one.",
  };
  return {
    status: "Server set · Signed out",
    detail: "Open the feature you need and review its sign-in message. A server address alone cannot confirm that the service is online.",
  };
}

export type EndpointNumber = 1 | 2;
export type PairProbes = [Probe, Probe];
type RpcHelp = Guidance & { edit?: EndpointNumber; limited?: boolean; denied?: boolean };

export function primaryHelp(network: string, probe: Probe): RpcHelp {
  const next = "Add a second independent provider to verify account data before signing.";
  if (probe.ok) return {
    status: "Endpoint 1 responded",
    detail: "One public account was readable. " + next,
    edit: 2,
  };
  const retry = probe.denied ? `Check your access settings or use a ${network} provider that accepts browser requests.`
    : probe.limited ? "Wait before testing again or switch providers."
    : `Check the URL, connection and browser access for ${network}.`;
  return {
    status: probe.denied ? "Endpoint 1 refused access" : probe.limited ? "Endpoint 1 rate limited" : "Endpoint 1 failed",
    detail: retry + " " + next,
    edit: 1,
  };
}

export function rpcHelp(network: string, pair: PairResult, probes?: PairProbes, single?: Probe): RpcHelp {
  if (!pair.ok && pair.problem === "secondMissing" && single) return primaryHelp(network, single);
  if (!pair.ok) return {
    status: pair.problem === "secondMissing" ? "One provider set" : "Check your providers",
    detail: `RPC providers read Solana accounts. Add an independent second ${network} provider to check the data before you sign. Two subdomains of one provider count as one.`,
    edit: 2,
  };
  if (!probes) return {
    status: "Two providers set",
    detail: `Test both ${network} providers with one public account. Before signing, the app checks the network and the accounts for your request again.`,
  };
  const [a, b] = probes;
  const firstDenied = !a.ok && a.denied;
  const secondDenied = !b.ok && b.denied;
  if (firstDenied || secondDenied) {
    const both = firstDenied && secondDenied;
    const edit = firstDenied ? 1 : 2;
    const other = firstDenied ? b : a;
    const otherStatus = both || other.ok ? "" : `Endpoint ${firstDenied ? 2 : 1} ` +
      (other.limited ? "is rate limited. Wait before testing again. " : "also failed. ");
    return {
      status: both ? "Both providers refused access" : `Endpoint ${edit} refused access`,
      detail: otherStatus +
        `Check your access settings or use a ${network} provider that accepts browser requests. Keep two independent providers.`,
      ...(both ? {} : { edit }), denied: true,
    };
  }
  const firstLimited = !a.ok && a.limited;
  const secondLimited = !b.ok && b.limited;
  if (firstLimited || secondLimited) {
    const both = firstLimited && secondLimited;
    const edit = firstLimited ? 1 : 2;
    const status = both ? "Both providers rate limited" : `Endpoint ${edit} rate limited`;
    const otherFailed = !both && !a.ok && !b.ok;
    return {
      status,
      detail: (otherFailed ? "The other endpoint also failed. " : "") +
        `Wait before testing again or switch to another ${network} provider. Keep two independent providers.`,
      ...(both ? {} : { edit }), limited: true,
    };
  }
  const verdict = compareProbes(a, b);
  if (verdict.kind === "agree") return {
    status: "Last test matched",
    detail: "Both providers returned the same data for one public account. Signing checks the network and the accounts for your request again.",
  };
  if (verdict.kind === "disagree") return {
    status: "Providers disagree",
    detail: `Check that both providers use ${network}. If the difference persists, replace the unreliable provider before signing.`,
  };
  return verdict.which === "both" ? {
    status: "Both providers failed",
    detail: `Check your internet connection and both ${network} URLs before testing again.`,
  } : {
    status: `Endpoint ${verdict.which} failed`,
    detail: `Check the URL and confirm the provider accepts browser requests for ${network}.`,
    edit: verdict.which,
  };
}
