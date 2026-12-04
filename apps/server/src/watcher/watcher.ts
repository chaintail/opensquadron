import { ProposalViewSchema } from "@opensquadron/contracts";
import type { Address, ProposalStatus, PushType } from "@opensquadron/contracts";
import { canExecuteProposal } from "@opensquadron/squads";
import { Notifier, NotificationStore, notificationMessage } from "../notify/index.ts";
import type { ProposalSource } from "./source.ts";

export interface PollResult { squadrons: number; proposals: number; queued: number; delivered: number; failed: number; errors: Address[] }
const terminal = (status: ProposalStatus) => ["executed", "rejected", "cancelled"].includes(status);

export class ProposalWatcher {
  private store: NotificationStore;
  private source: ProposalSource;
  private notifier: Notifier;
  private webOrigin: string;
  private now: () => number;
  private running: Promise<PollResult> | undefined;
  private scheduled = false;
  constructor(options: { store: NotificationStore; source: ProposalSource; notifier: Notifier; webOrigin: string; now?: () => number }) {
    this.store = options.store; this.source = options.source; this.notifier = options.notifier;
    this.webOrigin = options.webOrigin; this.now = options.now ?? Date.now;
    // Validate link configuration before taking a polling slot.
    notificationMessage({ type: "proposal.new", multisig: "11111111111111111111111111111111", index: "1", eventId: "validate", webOrigin: this.webOrigin });
  }
  poll(): Promise<PollResult> {
    if (this.running) return this.running;
    this.running = this.run().finally(() => { this.running = undefined; });
    return this.running;
  }
  async drain(): Promise<void> { await this.running; }
  private async run(): Promise<PollResult> {
    const result: PollResult = { squadrons: 0, proposals: 0, queued: 0, delivered: 0, failed: 0, errors: [] };
    for (const multisig of this.store.squadrons()) {
      try {
        const rows = (await this.source(multisig)).map(p => ProposalViewSchema.parse(p));
        if (rows.some(p => p.multisig !== multisig) || new Set(rows.map(p => p.index)).size !== rows.length) throw new Error("Invalid squadron proposal page");
        const now = this.now();
        let queued = 0;
        this.store.transaction(() => {
          for (const proposal of rows) {
            const previous = this.store.observation(multisig, proposal.index);
            const slot = proposal.read.accounts.find(a => a.address === proposal.pdas.proposal)?.slot ?? 0;
            if (!proposal.read.match) throw new Error("Proposal read did not match");
            if (previous && (slot < previous.slot || proposal.statusAt < previous.statusAt || terminal(previous.status))) continue;
            const events: PushType[] = [];
            if (!proposal.stale && ["active", "approved"].includes(proposal.status) && (!previous || previous.status === "draft")) events.push("proposal.new");
            if (proposal.status === "approved" && previous?.status !== "approved") events.push("proposal.approved");
            if (canExecuteProposal(proposal, now)) events.push("proposal.unlocked");
            // First seeing terminal history establishes a baseline; it must not flood newly registered devices.
            if (proposal.status === "executed" && previous) events.push("proposal.executed");
            for (const type of events) {
              const message = notificationMessage({ type, multisig, index: proposal.index, eventId: "lifecycle", webOrigin: this.webOrigin });
              if (this.store.enqueue(message.notification, message.payload, now)) queued++;
            }
            this.store.observe(multisig, proposal.index, { status: proposal.status, statusAt: proposal.statusAt, slot });
          }
        });
        result.queued += queued; result.proposals += rows.length; result.squadrons++;
      } catch { result.errors.push(multisig); }
    }
    Object.assign(result, await this.notifier.flush());
    return result;
  }

  /** Schedule after each completed poll, never overlap, and drain before core closes SQLite. */
  start(intervalMs = 15_000, onResult: (result: PollResult | null) => void = () => {}) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) throw new Error("Invalid poll interval");
    if (this.scheduled) throw new Error("Watcher is already scheduled");
    this.scheduled = true;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: Promise<void> | undefined;
    const report = (result: PollResult | null) => { try { onResult(result); } catch { /* Diagnostics must not stop polling. */ } };
    const tick = () => {
      active = this.poll().then(report, () => { report(null); }).then(() => {
        if (!stopped) { timer = setTimeout(tick, intervalMs); timer.unref(); }
      });
    };
    tick();
    return { close: async () => { stopped = true; clearTimeout(timer); await active; this.scheduled = false; } };
  }
}
