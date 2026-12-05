/**
 * Development builds only, like devProvider.ts: main.tsx loads this module behind
 * `import.meta.env.DEV`, so a release bundle never contains it or the run it serves. Its own module,
 * so a page that replaces devProvider.ts (the connect harness) keeps it.
 */
import runJson from "@opensquadron/contracts/fixtures/agentic/agent-run.json" with { type: "json" };
import { AgentRunRecordSchema } from "@opensquadron/contracts/agentic";
import type { AgentRunReader } from "../panels/why/data.ts";

/** The agent runs of the local data set, for the "Why" panel of the proposals an agent made. */
export function createDevAgentRuns(): AgentRunReader {
  const runs = [AgentRunRecordSchema.parse(runJson)];
  return async ({ multisig, runId }) => {
    const run = runs.find((r) => r.multisig === multisig && r.runId === runId);
    if (!run) throw new Error("No such agent run in the local data set");
    return structuredClone(run);
  };
}
