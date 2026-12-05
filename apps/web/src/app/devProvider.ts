/**
 * Development builds only. main.tsx loads this module behind `import.meta.env.DEV`, so a release
 * bundle never contains it or the local data set it serves.
 */
import runJson from "@opensquadron/contracts/fixtures/agentic/agent-run.json" with { type: "json" };
import { AgentRunRecordSchema } from "@opensquadron/contracts/agentic";
import { createFixtureProvider } from "../data/fixture/index.ts";
import type { DataProvider } from "../data/api/index.ts";
import type { AgentRunReader } from "../panels/why/data.ts";

export function createDevProvider(): DataProvider {
  return createFixtureProvider();
}

/** The agent runs of the local data set, for the "Why" panel of the proposals an agent made. */
export function createDevAgentRuns(): AgentRunReader {
  const runs = [AgentRunRecordSchema.parse(runJson)];
  return async ({ multisig, runId }) => {
    const run = runs.find((r) => r.multisig === multisig && r.runId === runId);
    if (!run) throw new Error("No such agent run in the local data set");
    return structuredClone(run);
  };
}
