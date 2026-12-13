/** Component fixture only. Every action is inert and no wallet or transport is installed. */
import "../../../data/live/runtime.ts";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { KitStyles } from "@opensquadron/ui-web";
import type { DecodedAction, ProposalView } from "@opensquadron/contracts";
import "../../../app/shell.css";
import { createFixtureData } from "../../../data/fixture/index.ts";
import type { SigningRead } from "../engine.ts";
import { unknownInstructionBlock } from "../model.ts";
import { SignStyles } from "../parts.tsx";
import { SigningStrip } from "../SignPage.tsx";
import { SignSheet } from "../SignSheet.tsx";
import type { Phase } from "../useSignFlow.ts";
import { examples } from "./terms.ts";

const data = createFixtureData();
const { snapshot } = data;
const now = Date.now();
const base = data.proposals.find(p => p.index === "6")!;
const query = new URLSearchParams(location.search);
const name = query.get("case")!;
const result = name === "result";
const batch = name === "batch";
const record = name === "record";
const actions: DecodedAction[] = result ? examples.double : batch ? examples.single : record ? [] : examples[name as keyof typeof examples];
const member = snapshot.members.find(m => m.vote)!;
const agent = { ...member, kind: "agent" as const, label: "Current agent name" };
const proposal: ProposalView = {
  ...base, creator: member.key, status: record ? "executed" : "active",
  kind: batch ? "batch" : record ? "config" : "vault", actions,
};
const read: SigningRead = {
  kind: "read", endpoints: ["https://a.invalid", "https://b.invalid"], slot: 1, multisig: snapshot.multisig,
  index: proposal.index, txKind: "vault", status: "active", stale: false, statusAt: proposal.statusAt,
  threshold: 2, timeLockSec: 600, rejectCutoff: 2,
  members: [member.key], voters: [member.key], executors: [member.key],
  approved: [], rejected: [], cancelled: [], vaultIndex: 0, vault: snapshot.vaults[0]!.address,
  actions, flags: [], payload: new Uint8Array(), transactionAccount: new Uint8Array(), chainNow: now, readAt: now,
};
const phase: Phase = batch ? { p: "checking" }
  : result ? { p: "done", read, at: now, signature: "1".repeat(64) }
  : name === "unknown" ? { p: "blocked", read, block: unknownInstructionBlock() } : { p: "ready", read };
const refused = () => { throw new Error("No signing capability"); };

function View() {
  const [open, setOpen] = useState(false);
  return (
    <div className="sg-page">
      <KitStyles />
      <SignStyles />
      <SigningStrip p={proposal} now={now} squadron={{ ...snapshot, members: [agent] }} keyAddr={null} settlement={undefined} />
      <button onClick={() => setOpen(true)}>Open review</button>
      <SignSheet open={open} index={proposal.index} action={result ? "execute" : batch ? "cancel" : "approve"}
        signer={{ wallet: "Offline fixture", key: member.key }} projection={proposal} phase={phase} explorer={() => "#"}
        price={{ state: "none", message: "", key: "" }} priceIssue={null} checkingPrice={false}
        onConfirm={refused} onRetry={refused} onClose={() => setOpen(false)} />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<View />);
