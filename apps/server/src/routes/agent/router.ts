/**
 * Agent and policy HTTP routes (PLAN section 4.3, `packages/contracts/openapi-agentic.yaml`):
 *
 *   GET   /v1/squadrons/:multisig/policy            (public)
 *   PUT   /v1/squadrons/:multisig/policy            (member session, signed Policy)
 *   POST  /v1/squadrons/:multisig/policy/signatures (member session, additional voter signature over policy hash)
 *   GET   /v1/squadrons/:multisig/agent             (public; includes typed policyApproval threshold status)
 *   POST  /v1/squadrons/:multisig/agent             (member session)
 *   PATCH /v1/squadrons/:multisig/agent             (member session; pause/resume, duties, runNow)
 *   GET   /v1/squadrons/:multisig/agent/runs        (member session; newest first, limit & before)
 *   GET   /v1/squadrons/:multisig/agent/runs/:runId (member session; single AgentRunRecord)
 *
 * All privileged routes use core's SIWS member session (`core.auth.requireMember`) and store-backed
 * rate limits. `runNow` is refused without a signed-in on-chain member of the target squadron.
 */
import { Router } from "express";
import type { Response } from "express";
import { PublicKey } from "@solana/web3.js";
import { AddressSchema } from "@opensquadron/contracts";
import type { Address } from "@opensquadron/contracts";
import {
  AgentCreateRequestSchema,
  AgentCreatedSchema,
  AgentPatchSchema,
  AgentRunRecordSchema,
  PolicySchema,
  RUN_ID_PATTERN,
} from "@opensquadron/contracts/agentic";
import type { CoreServices } from "../../core/app.ts";
import { sessionFrom } from "../../core/auth.ts";
import { HttpError } from "../../core/errors.ts";
import {
  AgentStateViewSchema,
  PolicyApprovalResponseSchema,
} from "../../agent-host/runner/index.ts";
import type { AgentHost } from "../../agent-host/runner/index.ts";

export interface AgentRouterOptions {
  now?: () => number;
  writeRateMax?: number;
  runNowRateMax?: number;
  env?: NodeJS.ProcessEnv;
}

const RUN_ID_RE = new RegExp(RUN_ID_PATTERN);

function parsePositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`Invalid agent route configuration: ${name}`);
  }
  return value;
}

function parseMultisig(raw: unknown): Address {
  const parsed = AddressSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, "INVALID_MULTISIG", "Enter a valid multisig address.");
  try {
    if (new PublicKey(parsed.data).toBase58() !== parsed.data) {
      throw new Error("Non-canonical address");
    }
  } catch {
    throw new HttpError(400, "INVALID_MULTISIG", "Enter a valid multisig address.");
  }
  return parsed.data;
}

function singleQuery(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new HttpError(400, "INVALID_REQUEST", "Query parameters must be single strings.");
  }
  return value;
}

export function createAgentRouter(
  core: CoreServices,
  host: AgentHost,
  options: AgentRouterOptions = {},
): Router {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const windowMs = core.config.rateLimitWindowMs;
  const writeRateMax = options.writeRateMax ?? parsePositiveInt(env, "AGENT_WRITE_RATE_MAX", 30, 10_000);
  const runNowRateMax = options.runNowRateMax ?? parsePositiveInt(env, "AGENT_RUN_NOW_RATE_MAX", 6, 1_000);

  const chargeLimit = (res: Response, key: string, max: number): void => {
    const time = now();
    const result = core.store.rateLimit(key, max, windowMs, time);
    if (!result.allowed) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((result.resetAt - time) / 1000))));
      throw new HttpError(429, "RATE_LIMITED", "Too many agent requests. Try again shortly.");
    }
  };

  const requireSquadronMember = core.auth.requireMember((req) => req.params.multisig);

  const router = Router();

  // ---- Policy ----

  router.get("/squadrons/:multisig/policy", (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const policy = host.getPolicy(multisig);
    if (!policy) throw new HttpError(404, "POLICY_NOT_FOUND", "No policy has been stored for this squadron.");
    res.json(PolicySchema.parse(policy));
  });

  router.put("/squadrons/:multisig/policy", requireSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const principal = sessionFrom(res);
    chargeLimit(res, `agent:write:${multisig}:${principal.address}`, writeRateMax);
    try {
      const stored = await host.putPolicy(multisig, req.body);
      res.json(PolicySchema.parse(stored));
    } catch (error) {
      if (error instanceof HttpError && error.code === "POLICY_DAILY_WRITE_LIMIT") {
        const time = now();
        const nextDayMs = (Math.floor(time / 86_400_000) + 1) * 86_400_000;
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil((nextDayMs - time) / 1000))));
      }
      throw error;
    }
  });

  router.post("/squadrons/:multisig/policy/signatures", requireSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const principal = sessionFrom(res);
    chargeLimit(res, `agent:write:${multisig}:${principal.address}`, writeRateMax);
    const approval = await host.addPolicySignature(multisig, req.body);
    res.status(201).json(PolicyApprovalResponseSchema.parse(approval));
  });

  // ---- Agent member & run-now ----

  router.get("/squadrons/:multisig/agent", async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const view = await host.getAgent(multisig);
    if (!view) throw new HttpError(404, "AGENT_NOT_FOUND", "This squadron has no agent member.");
    res.json(AgentStateViewSchema.parse(view));
  });

  router.post("/squadrons/:multisig/agent", requireSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const principal = sessionFrom(res);
    chargeLimit(res, `agent:write:${multisig}:${principal.address}`, writeRateMax);
    const rawBody = req.body === undefined || req.body === null ? {} : req.body;
    const parsed = AgentCreateRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_REQUEST", "Provide a valid agent label and duties.");
    }
    const created = await host.createAgent(multisig, parsed.data);
    res.status(201).json(AgentCreatedSchema.parse(created));
  });

  router.patch("/squadrons/:multisig/agent", requireSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const parsed = AgentPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_REQUEST", "Provide valid paused, duties or runNow fields.");
    }
    if (parsed.data.paused === true && parsed.data.runNow === true) {
      throw new HttpError(400, "INVALID_REQUEST", "Cannot pause and run the agent in the same request.");
    }
    const principal = sessionFrom(res);
    const isPauseOnly = parsed.data.paused === true && parsed.data.duties === undefined && parsed.data.runNow === undefined;
    if (!isPauseOnly) {
      chargeLimit(res, `agent:write:${multisig}:${principal.address}`, writeRateMax);
    }
    if (parsed.data.runNow === true) {
      chargeLimit(res, `agent:run-now:${multisig}:${principal.address}`, runNowRateMax);
    }
    try {
      const view = await host.patchAgent(multisig, parsed.data);
      res.json(AgentStateViewSchema.parse(view));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "AGENT_RUN_FAILED", "The agent action could not be completed. Try again shortly.");
    }
  });

  // ---- Agent run audit log ----

  router.get("/squadrons/:multisig/agent/runs", requireSquadronMember, (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const limitRaw = singleQuery(req.query.limit);
    let limit: number | undefined;
    if (limitRaw !== undefined) {
      if (!/^[1-9][0-9]{0,2}$/.test(limitRaw)) {
        throw new HttpError(400, "INVALID_LIMIT", "Limit must be an integer from 1 to 100.");
      }
      const parsedLimit = Number(limitRaw);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new HttpError(400, "INVALID_LIMIT", "Limit must be an integer from 1 to 100.");
      }
      limit = parsedLimit;
    }
    const before = singleQuery(req.query.before);
    if (before !== undefined && !RUN_ID_RE.test(before)) {
      throw new HttpError(400, "INVALID_BEFORE", "Enter a valid run id for the before cursor.");
    }
    const runs = host.listRuns(multisig, {
      ...(limit !== undefined ? { limit } : {}),
      ...(before !== undefined ? { before } : {}),
    });
    res.json(AgentRunRecordSchema.array().parse(runs));
  });

  router.get("/squadrons/:multisig/agent/runs/:runId", requireSquadronMember, (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const runId = req.params.runId;
    if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) {
      throw new HttpError(400, "INVALID_RUN_ID", "Enter a valid run id.");
    }
    const record = host.getRun(multisig, runId);
    if (!record) throw new HttpError(404, "RUN_NOT_FOUND", "No agent run with that id exists for this squadron.");
    res.json(AgentRunRecordSchema.parse(record));
  });

  return router;
}
