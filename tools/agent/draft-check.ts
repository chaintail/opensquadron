/**
 * Runs the treasury agent's own steps once against a real squadron and stops at an unsigned draft.
 *
 *   COINGECKO_API_KEY=<key> COINGECKO_PLAN=<plan> RPC_URL=<rpc> READ_RPC_SECONDARY=<other rpc> \
 *   node tools/agent/draft-check.ts --multisig <address> --agent <address> [--max-asset 45] [--out file.json]
 *
 * Every step is the function the hosted runner calls: the two-endpoint permission check, the vault read,
 * CoinGecko prices and pools, the policy evaluation, the sizing, the Jupiter route and the proposal-only
 * guard. The policy comes from the command line and is not signed by members, so the hosted runner would not
 * propose under it. This process loads no key, calls no signer and sends no transaction.
 */
import { writeFileSync } from "node:fs";
import { SolanaRpc } from "@opensquadron/solana";
import { createCoinGecko } from "@opensquadron/market";
import type { CoinGeckoOptions } from "@opensquadron/market";
import type { Policy } from "@opensquadron/contracts/agentic";
import { policyHash } from "@opensquadron/policy";
import { chooseOption, createRuleProvider, runTools } from "@opensquadron/agent";
import { draftProposal, makeRunId, verifyOnChainAgentPermissions } from "@opensquadron/agent/server";
import { createAgentTreasurySource, createConfiguredSwapPlanner } from "../../apps/server/src/agent-host/runner/treasury.ts";

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const value = i < 0 ? fallback : process.argv[i + 1];
  if (!value) throw new Error(`--${name} is required`);
  return value;
}
function setting(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
const host = (url: string) => new URL(url).host;

const multisig = arg("multisig");
const agent = arg("agent");
const endpoints = [setting("RPC_URL"), setting("READ_RPC_SECONDARY")];
const rpc = new SolanaRpc(endpoints, { timeoutMs: 15_000, retries: 1, batchSize: 1 });
const coingecko = createCoinGecko({ apiKey: setting("COINGECKO_API_KEY"), plan: setting("COINGECKO_PLAN") as CoinGeckoOptions["plan"] });

const rules = {
  version: 1, monthlySpendUsd: "1", minRunwayMonths: 0, maxSingleAssetPct: Number(arg("max-asset", "45")),
  maxExecutionDiscountBps: 100, maxProviderSpreadBps: 100, maxPoolImpactBps: 10, hedgeBandPct: [], maxLeverage: "3",
  agent: { mayPropose: true, maxProposalsPerDay: 1, actions: ["alert", "swap"] as Policy["agent"]["actions"] },
};
const unsigned = { ...rules, signedBy: agent, sig: "" };
const policy: Policy = { ...unsigned, hash: await policyHash({ ...unsigned, hash: "" }) };

const startedAt = new Date();
// 1. The same on-chain gate as a hosted run: this key may hold Initiate and nothing else.
const verified = await verifyOnChainAgentPermissions(rpc, multisig, agent);
// 2 to 4. Vault, CoinGecko, policy, sizing, Jupiter route.
const swap = createConfiguredSwapPlanner();
const tools = await runTools({
  source: createAgentTreasurySource(rpc, { agentKeyFor: () => agent }),
  multisig, coingecko, policy, ...(swap ? { swap } : {}),
});
// 5. Rule order chooses; no language model is involved.
const chosen = tools.options.length > 0
  ? await chooseOption(createRuleProvider(), {
      facts: { multisig, trigger: "runNow", evaluations: tools.evaluations, reasons: tools.reasons },
      options: tools.options.map((o) => ({ id: o.id, summary: o.summary })),
    })
  : null;
const option = tools.options.find((o) => o.id === chosen?.id);
// 6. Draft. draftProposal throws when the bytes do anything except create this one proposal.
const runId = makeRunId();
const draft = option
  ? await draftProposal({ rpc, agent, multisig, runId, option, transactionIndex: tools.transactionIndex })
  : null;

const evidence = {
  format: "opensquadron-agent-draft-check-v1",
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  network: "mainnet-beta",
  endpoints: endpoints.map(host),
  multisig, agent,
  threshold: verified.threshold,
  policy: { signedByMembers: false, ...rules },
  balances: tools.treasury.balances.map((b) => ({ vault: b.owner, asset: b.asset.symbol ?? b.asset.mint, decimals: b.asset.decimals, amount: b.amount })),
  inputs: tools.inputs.map((i) => ({ ...i, ...(i.endpoint ? { endpoint: host(i.endpoint) } : {}) })),
  evaluations: tools.evaluations,
  status: tools.status,
  reasons: tools.reasons,
  refused: tools.refused?.map((r) => ({ id: r.id, reason: r.reason })),
  option: option ? { id: option.id, summary: option.summary, effect: option.effect } : null,
  draft: draft ? {
    runId, memo: draft.plan.memo, transactionIndex: draft.transactionIndex, vaultMessageSha256: draft.payloadHash,
    transactions: draft.steps.map((s) => ({ action: s.intent.action, unsignedTxB64: s.prepared.txB64 })),
    proposalOnlyGuard: "passed",
  } : null,
  signed: false,
  sent: false,
};
const text = `${JSON.stringify(evidence, null, 2)}\n`;
const out = process.argv.includes("--out") ? arg("out") : undefined;
if (out) writeFileSync(out, text);
console.log(`${evidence.status}: ${option?.summary ?? tools.reasons.join(" ")}`);
console.log(draft ? `Draft for proposal #${draft.transactionIndex}: ${draft.steps.length} unsigned transaction(s), guard passed. Not signed, not sent.` : "No draft.");
