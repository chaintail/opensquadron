/**
 * Agent, policy and briefing HTTP routes (PLAN section 4.3, `packages/contracts/openapi-agentic.yaml`):
 *
 *   GET   /v1/squadrons/:multisig/policy                    (public; active policy only)
 *   GET   /v1/squadrons/:multisig/policy/pending            (public; pending policy collecting signatures)
 *   PUT   /v1/squadrons/:multisig/policy                    (member session, signed Policy)
 *   POST  /v1/squadrons/:multisig/policy/signatures         (member session, additional voter signature over policy hash)
 *   GET   /v1/squadrons/:multisig/agent                     (public; includes typed policyApproval threshold status)
 *   POST  /v1/squadrons/:multisig/agent                     (member session)
 *   PATCH /v1/squadrons/:multisig/agent                     (member session; pause/resume, duties, runNow)
 *   GET   /v1/squadrons/:multisig/agent/runs                (member session; newest first, limit & before)
 *   GET   /v1/squadrons/:multisig/agent/runs/:runId         (member session; single AgentRunRecord)
 *   GET   /v1/squadrons/:multisig/agent/briefings           (member session; newest first, limit & before)
 *   GET   /v1/squadrons/:multisig/agent/briefings/latest    (member session; latest Briefing)
 *   GET   /v1/squadrons/:multisig/agent/briefings/:id       (member session; single Briefing by id)
 *
 * All privileged routes use core's SIWS member session (`core.auth.requireMember`) and store-backed
 * rate limits. `runNow`, run reads and briefing reads are refused without a signed-in on-chain member
 * of the target squadron.
 */
import { Router } from "express";
import type { Request, RequestHandler, Response } from "express";
import { PublicKey } from "@solana/web3.js";
import { AddressSchema } from "@opensquadron/contracts";
import type { Address, MemberPermissions } from "@opensquadron/contracts";
import {
  AgentCreateRequestSchema,
  AgentCreatedSchema,
  AgentPatchSchema,
  AgentRunRecordSchema,
  PolicySchema,
  RUN_ID_PATTERN,
} from "@opensquadron/contracts/agentic";
import {
  DEFAULT_AGENT_PAUSE_RATE_MAX,
  DEFAULT_AGENT_PAUSE_SESSION_RATE_MAX,
} from "../../core/app.ts";
import type { CoreServices } from "../../core/app.ts";
import { sessionFrom } from "../../core/auth.ts";
import { parseAgentSquadrons, validateAgentSquadrons } from "../../core/config.ts";
import { HttpError } from "../../core/errors.ts";
import {
  AGENT_NOT_OFFERED_CODE,
  AGENT_NOT_OFFERED_MESSAGE,
  AGENT_NOT_OFFERED_STATUS,
  AgentStateViewSchema,
  BRIEFING_ID_PATTERN,
  BriefingListResponseSchema,
  BriefingResponseSchema,
  PendingPolicyStateResponseSchema,
  PolicyApprovalResponseSchema,
  agentNotOfferedError,
} from "../../agent-host/runner/index.ts";
import type { AgentHost } from "../../agent-host/runner/index.ts";

/** Default reserved membership-read RPC budget per listed squadron per window exclusively for pure pause (AG-24, AG-25). */
export const DEFAULT_PAUSE_RESERVED_RPC_BUDGET = 60;
/** Default freshness window (5 min = 300 s) for falling back to already-verified membership on pure pause when upstream RPC returns 503 (AG-24, AG-25). */
export const DEFAULT_PAUSE_MEMBERSHIP_FRESHNESS_MS = 300_000;
/** Default per-session-per-squadron `runNow` limit per window (AG-21, AG-26). */
export const DEFAULT_RUN_NOW_RATE_MAX = 6;
/** Default per-session `runNow` limit across all squadrons per window (AG-21, AG-26). */
export const DEFAULT_RUN_NOW_SESSION_RATE_MAX = 12;
/** Default per-listed-squadron `runNow` limit across all member sessions per window (AG-26). */
export const DEFAULT_RUN_NOW_SQUADRON_RATE_MAX = 6;
const MAX_PAUSE_RESERVED_RPC_BUDGET = 2_000;
const MAX_PAUSE_MEMBERSHIP_FRESHNESS_MS = 300_000;
const MAX_VERIFIED_MEMBERSHIP_CACHE = 4_096;

export interface AgentRouterOptions {
  now?: () => number;
  /** Operator allowlist override (`AGENT_SQUADRONS`); defaults to `host.isOffered` or `core.config.agentSquadrons`. */
  allowedSquadrons?: readonly Address[];
  writeRateMax?: number;
  writeSessionRateMax?: number;
  runNowRateMax?: number;
  runNowSessionRateMax?: number;
  /** Maximum `runNow` requests per listed squadron across all member sessions per window (AG-26). Default 6. */
  runNowSquadronRateMax?: number;
  pauseRateMax?: number;
  pauseSessionRateMax?: number;
  /** Reserved per-window membership-read RPC budget per listed squadron exclusively for pure-pause requests (AG-24, AG-25). Default 60. */
  pauseReservedRpcBudget?: number;
  /** Freshness window (ms, at most 300_000) for verified-membership fallback on pure pause during upstream 503 (AG-24, AG-25). Default 300_000. */
  pauseMembershipFreshnessMs?: number;
  env?: NodeJS.ProcessEnv;
}

const RUN_ID_RE = new RegExp(RUN_ID_PATTERN);
const BRIEFING_ID_RE = new RegExp(BRIEFING_ID_PATTERN);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPurePauseBody(body: unknown): boolean {
  if (!isPlainObject(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === "paused" && body.paused === true;
}

function parsePositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`Invalid agent route configuration: ${name}`);
  }
  return value;
}

function parseNonNegativeInt(env: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`Invalid agent route configuration: ${name}`);
  }
  return value;
}

function invokeMiddleware(handler: RequestHandler, req: Request, res: Response): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    try {
      const maybePromise = handler(req, res, (err?: unknown) => {
        if (err !== undefined && err !== null) reject(err);
        else resolve();
      }) as unknown;
      if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === "function") {
        void (maybePromise as PromiseLike<unknown>).then(undefined, reject);
      }
    } catch (error) {
      reject(error);
    }
  });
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

function parseLimitQuery(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[1-9][0-9]{0,2}$/.test(raw)) {
    throw new HttpError(400, "INVALID_LIMIT", "Limit must be an integer from 1 to 100.");
  }
  const parsedLimit = Number(raw);
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    throw new HttpError(400, "INVALID_LIMIT", "Limit must be an integer from 1 to 100.");
  }
  return parsedLimit;
}

function requireHost(host: AgentHost | null): AgentHost {
  if (!host) {
    throw new HttpError(503, "AGENT_UNAVAILABLE", "The agent host is not configured.");
  }
  return host;
}

export function createAgentRouter(
  core: CoreServices,
  host: AgentHost | null,
  options: AgentRouterOptions = {},
): Router {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const windowMs = core.config.rateLimitWindowMs;
  const writeRateMax = options.writeRateMax ?? parsePositiveInt(env, "AGENT_WRITE_RATE_MAX", 30, 10_000);
  const writeSessionRateMax = options.writeSessionRateMax
    ?? parsePositiveInt(env, "AGENT_WRITE_SESSION_RATE_MAX", Math.max(writeRateMax * 2, 60), 20_000);
  const runNowRateMax = options.runNowRateMax ?? parsePositiveInt(env, "AGENT_RUN_NOW_RATE_MAX", DEFAULT_RUN_NOW_RATE_MAX, 1_000);
  const runNowSessionRateMax = options.runNowSessionRateMax
    ?? parsePositiveInt(env, "AGENT_RUN_NOW_SESSION_RATE_MAX", Math.max(runNowRateMax * 2, DEFAULT_RUN_NOW_SESSION_RATE_MAX), 2_000);
  const runNowSquadronRateMax = options.runNowSquadronRateMax
    ?? parsePositiveInt(env, "AGENT_RUN_NOW_SQUADRON_RATE_MAX", Math.max(DEFAULT_RUN_NOW_SQUADRON_RATE_MAX, runNowRateMax), 2_000);
  const pauseRateMax = options.pauseRateMax
    ?? parsePositiveInt(env, "AGENT_PAUSE_RATE_MAX", DEFAULT_AGENT_PAUSE_RATE_MAX, 1_000);
  const pauseSessionRateMax = options.pauseSessionRateMax
    ?? parsePositiveInt(env, "AGENT_PAUSE_SESSION_RATE_MAX", Math.max(DEFAULT_AGENT_PAUSE_SESSION_RATE_MAX, pauseRateMax * 2), 2_000);
  const pauseReservedRpcBudget = options.pauseReservedRpcBudget
    ?? parsePositiveInt(env, "AGENT_PAUSE_RESERVED_RPC_BUDGET", DEFAULT_PAUSE_RESERVED_RPC_BUDGET, MAX_PAUSE_RESERVED_RPC_BUDGET);
  if (!Number.isInteger(pauseReservedRpcBudget) || pauseReservedRpcBudget < 1 || pauseReservedRpcBudget > MAX_PAUSE_RESERVED_RPC_BUDGET) {
    throw new Error("Invalid agent route configuration: pauseReservedRpcBudget");
  }
  const pauseMembershipFreshnessMs = options.pauseMembershipFreshnessMs
    ?? parseNonNegativeInt(
      env,
      "AGENT_PAUSE_MEMBERSHIP_FRESHNESS_MS",
      DEFAULT_PAUSE_MEMBERSHIP_FRESHNESS_MS,
      MAX_PAUSE_MEMBERSHIP_FRESHNESS_MS,
    );
  if (
    !Number.isInteger(pauseMembershipFreshnessMs)
    || pauseMembershipFreshnessMs < 0
    || pauseMembershipFreshnessMs > MAX_PAUSE_MEMBERSHIP_FRESHNESS_MS
  ) {
    throw new Error("Invalid agent route configuration: pauseMembershipFreshnessMs");
  }

  const explicitAllowed = options.allowedSquadrons !== undefined
    ? new Set<Address>(validateAgentSquadrons(options.allowedSquadrons))
    : null;
  const hostHasAllowlist = Boolean(host && typeof host.isOffered === "function");
  const fallbackAllowed = explicitAllowed === null && !hostHasAllowlist
    ? new Set<Address>(
        options.env !== undefined && Object.hasOwn(options.env, "AGENT_SQUADRONS")
          ? parseAgentSquadrons(options.env.AGENT_SQUADRONS)
          : (core.config.agentSquadrons ?? []),
      )
    : null;
  const isOffered = (multisig: Address): boolean => {
    if (explicitAllowed !== null) return explicitAllowed.has(multisig);
    if (hostHasAllowlist) return host!.isOffered(multisig);
    return fallbackAllowed!.has(multisig);
  };

  // FIX-QA03C7 point 2: EVERY agent route checks the operator allowlist FIRST before any limiter,
  // reserve, budget, slot, session lookup, database write, or outbound RPC read.
  const requireOfferedSquadron: RequestHandler = (req, _res, next) => {
    try {
      const multisig = parseMultisig(req.params.multisig);
      if (!isOffered(multisig)) {
        throw agentNotOfferedError();
      }
      next();
    } catch (error) {
      next(error);
    }
  };

  // Bounded cache of recently verified on-chain squadron memberships (AG-24 point 4, AG-25):
  // used ONLY as a freshness-bounded fallback for pure pause if upstream membership RPC answers 503,
  // and immediately evicted if on-chain verification returns 403 NOT_A_MEMBER.
  const verifiedMemberships = new Map<string, { member: MemberPermissions; verifiedAt: number }>();
  const membershipKey = (multisig: Address, address: Address): string => `${multisig}:${address}`;
  const recordVerifiedMembership = (multisig: Address, address: Address, member: MemberPermissions, time: number): void => {
    const key = membershipKey(multisig, address);
    if (verifiedMemberships.has(key)) {
      verifiedMemberships.delete(key);
    } else if (verifiedMemberships.size >= MAX_VERIFIED_MEMBERSHIP_CACHE) {
      const oldest = verifiedMemberships.keys().next().value;
      if (oldest !== undefined) verifiedMemberships.delete(oldest);
    }
    verifiedMemberships.set(key, { member, verifiedAt: time });
  };
  const evictVerifiedMembership = (multisig: Address, address: Address): void => {
    verifiedMemberships.delete(membershipKey(multisig, address));
  };
  const freshVerifiedMembership = (multisig: Address, address: Address, time: number): MemberPermissions | null => {
    if (pauseMembershipFreshnessMs <= 0) return null;
    const entry = verifiedMemberships.get(membershipKey(multisig, address));
    if (!entry) return null;
    if (time < entry.verifiedAt || time - entry.verifiedAt > pauseMembershipFreshnessMs) {
      verifiedMemberships.delete(membershipKey(multisig, address));
      return null;
    }
    return entry.member;
  };

  const chargeLimit = (res: Response, key: string, max: number): void => {
    const time = now();
    const result = core.store.rateLimit(key, max, windowMs, time);
    if (!result.allowed) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((result.resetAt - time) / 1000))));
      throw new HttpError(429, "RATE_LIMITED", "Too many agent requests. Try again shortly.");
    }
  };

  const applyWriteLimits = (req: Request, res: Response, multisig: Address, sessionAddress: Address): void => {
    const isPatch = req.method === "PATCH";
    const pauseOnly = isPatch && isPurePauseBody(req.body);
    if (pauseOnly) {
      if (!res.locals.agentPauseRateChecked) {
        chargeLimit(res, `agent:pause:${multisig}:${sessionAddress}`, pauseRateMax);
        chargeLimit(res, `agent:pause:session:${sessionAddress}`, pauseSessionRateMax);
        res.locals.agentPauseRateChecked = true;
      }
      return;
    }
    if (!res.locals.agentWriteRateChecked) {
      chargeLimit(res, `agent:write:${multisig}:${sessionAddress}`, writeRateMax);
      chargeLimit(res, `agent:write:session:${sessionAddress}`, writeSessionRateMax);
      if (isPatch && isPlainObject(req.body) && req.body.runNow === true) {
        chargeLimit(res, `agent:run-now:${multisig}:${sessionAddress}`, runNowRateMax);
        chargeLimit(res, `agent:run-now:session:${sessionAddress}`, runNowSessionRateMax);
      }
      res.locals.agentWriteRateChecked = true;
    }
  };

  // AG-21: authenticate locally from SQLite and enforce per-session and per-squadron limits
  // BEFORE `requireSquadronMember` performs any outbound membership RPC read.
  const limitAgentWriteBeforeMembership: RequestHandler = (req, res, next) => {
    try {
      if (typeof core.auth.authenticate !== "function") {
        next();
        return;
      }
      const principal = core.auth.authenticate(req.get("authorization"));
      const multisig = parseMultisig(req.params.multisig);
      applyWriteLimits(req, res, multisig, principal.address);
      next();
    } catch (error) {
      next(error);
    }
  };

  const baseRequireMember = core.auth.requireMember((req) => req.params.multisig);

  const requireSquadronMember: RequestHandler = async (req, res, next) => {
    try {
      await invokeMiddleware(baseRequireMember, req, res);
      const session = res.locals.session as { address?: Address } | undefined;
      const member = res.locals.member as MemberPermissions | undefined;
      const rawMs = req.params.multisig;
      if (typeof rawMs === "string" && session?.address && member) {
        recordVerifiedMembership(rawMs, session.address, member, now());
      }
      next();
    } catch (error) {
      if (error instanceof HttpError && error.status === 403 && typeof core.auth.authenticate === "function") {
        try {
          const principal = core.auth.authenticate(req.get("authorization"));
          const rawMs = req.params.multisig;
          if (typeof rawMs === "string") evictVerifiedMembership(rawMs, principal.address);
        } catch {
          // Ignore auth errors when evicting on 403.
        }
      }
      next(error);
    }
  };

  // AG-24 point 4 & AG-25: pure pause NEVER depends on agent run slots or agent RPC budgets.
  // Each listed squadron has its own dedicated per-window membership-read RPC reserve
  // (`agent:pause:rpc-reserve:<multisig>`, default 60/window) so members of one listed squadron
  // cannot spend another's reserve. Falls back to already-verified membership (at most 300 s old)
  // ONLY for pure pause `{"paused":true}`, always failing closed for unverified callers and
  // immediately evicting any member rejected with 403.
  const requirePauseOrSquadronMember: RequestHandler = async (req, res, next) => {
    // A pause can finish while an earlier resume is checking membership.
    res.locals.agentRevision = host?.agentRevision?.(parseMultisig(req.params.multisig));
    if (!isPurePauseBody(req.body) || typeof core.auth.authenticate !== "function") {
      await requireSquadronMember(req, res, next);
      return;
    }
    try {
      const session = core.auth.authenticate(req.get("authorization"));
      const multisig = parseMultisig(req.params.multisig);
      const time = now();
      if (typeof core.store.rateLimitStatus === "function" && Number.isInteger(core.config.sessionRateLimitMax)) {
        const deniedStatus = core.store.rateLimitStatus(
          `pause:denied:${session.address}`,
          core.config.sessionRateLimitMax,
          time,
        );
        if (!deniedStatus.allowed) {
          res.setHeader("Retry-After", String(Math.max(1, Math.ceil((deniedStatus.resetAt - time) / 1000))));
          throw new HttpError(429, "RATE_LIMITED", "Too many requests. Try again shortly.");
        }
      }
      const reserved = core.store.rateLimit(
        `agent:pause:rpc-reserve:${multisig}`,
        pauseReservedRpcBudget,
        windowMs,
        time,
      );
      if (reserved.allowed) {
        try {
          await invokeMiddleware(baseRequireMember, req, res);
          const member = res.locals.member as MemberPermissions | undefined;
          if (member) recordVerifiedMembership(multisig, session.address, member, now());
          next();
          return;
        } catch (error) {
          if (error instanceof HttpError && error.status === 403) {
            evictVerifiedMembership(multisig, session.address);
            next(error);
            return;
          }
          if (error instanceof HttpError && error.status === 503 && error.code === "MEMBERSHIP_UNAVAILABLE") {
            const checkNow = now();
            const cached = session.expiresAt > checkNow
              ? freshVerifiedMembership(multisig, session.address, checkNow)
              : null;
            if (cached) {
              res.locals.session = session;
              res.locals.member = cached;
              next();
              return;
            }
          }
          next(error);
          return;
        }
      }
      // Reserved pause membership RPC budget spent for this window: allow already-verified fresh sessions,
      // otherwise fail closed.
      const cached = session.expiresAt > time ? freshVerifiedMembership(multisig, session.address, time) : null;
      if (cached) {
        res.locals.session = session;
        res.locals.member = cached;
        next();
        return;
      }
      throw new HttpError(503, "MEMBERSHIP_UNAVAILABLE", "Squadron membership could not be checked.");
    } catch (error) {
      next(error);
    }
  };

  const router = Router();

  // ---- Policy ----

  router.get("/squadrons/:multisig/policy", requireOfferedSquadron, (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const policy = host ? host.getPolicy(multisig) : null;
    if (!policy) throw new HttpError(404, "POLICY_NOT_FOUND", "No policy has been stored for this squadron.");
    res.json(PolicySchema.parse(policy));
  });

  router.get("/squadrons/:multisig/policy/pending", requireOfferedSquadron, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const pending = host ? await host.getPendingPolicyState(multisig) : null;
    if (!pending) throw new HttpError(404, "PENDING_POLICY_NOT_FOUND", "No pending policy is waiting for signatures.");
    res.json(PendingPolicyStateResponseSchema.parse(pending));
  });

  router.put("/squadrons/:multisig/policy", requireOfferedSquadron, limitAgentWriteBeforeMembership, requireSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const principal = sessionFrom(res);
    applyWriteLimits(req, res, multisig, principal.address);
    try {
      const stored = await requireHost(host).putPolicy(multisig, req.body, { principal: principal.address });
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

  router.post("/squadrons/:multisig/policy/signatures", requireOfferedSquadron, limitAgentWriteBeforeMembership, requireSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const principal = sessionFrom(res);
    applyWriteLimits(req, res, multisig, principal.address);
    try {
      const approval = await requireHost(host).addPolicySignature(multisig, req.body, { principal: principal.address });
      res.status(201).json(PolicyApprovalResponseSchema.parse(approval));
    } catch (error) {
      if (error instanceof HttpError && error.code === "POLICY_SIGNATURE_DAILY_LIMIT") {
        const time = now();
        const nextDayMs = (Math.floor(time / 86_400_000) + 1) * 86_400_000;
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil((nextDayMs - time) / 1000))));
      }
      throw error;
    }
  });

  // ---- Agent member & run-now ----

  router.get("/squadrons/:multisig/agent", requireOfferedSquadron, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    if (!host?.hasKeys) throw new HttpError(503, "AGENT_UNAVAILABLE", "The agent key service is not configured.");
    const view = await host.getAgent(multisig);
    if (!view) throw new HttpError(404, "AGENT_NOT_FOUND", "This squadron has no agent key.");
    res.json(AgentStateViewSchema.parse(view));
  });

  router.post("/squadrons/:multisig/agent", requireOfferedSquadron, limitAgentWriteBeforeMembership, requireSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const principal = sessionFrom(res);
    applyWriteLimits(req, res, multisig, principal.address);
    const rawBody = req.body === undefined || req.body === null ? {} : req.body;
    const parsed = AgentCreateRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_REQUEST", "Provide a valid agent label and duties.");
    }
    const created = await requireHost(host).createAgent(multisig, parsed.data);
    res.status(201).json(AgentCreatedSchema.parse(created));
  });

  router.patch("/squadrons/:multisig/agent", requireOfferedSquadron, limitAgentWriteBeforeMembership, requirePauseOrSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const parsed = AgentPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new HttpError(400, "INVALID_REQUEST", "Provide valid paused, duties or runNow fields.");
    }
    if (parsed.data.paused === true && parsed.data.runNow === true) {
      throw new HttpError(400, "INVALID_REQUEST", "Cannot pause and run the agent in the same request.");
    }
    const principal = sessionFrom(res);
    applyWriteLimits(req, res, multisig, principal.address);
    // AG-26: enforce per-listed-squadron runNow rate across all member sessions AFTER membership is verified
    // so non-members cannot spend the squadron's runNow quota.
    if (parsed.data.runNow === true) {
      chargeLimit(res, `agent:run-now:squadron:${multisig}`, runNowSquadronRateMax);
    }
    try {
      const view = await requireHost(host).patchAgent(multisig, parsed.data, {
        principal: principal.address, revision: res.locals.agentRevision,
        assertSession: () => {
          // The paired status check can outlast a session or a sign-out.
          if (core.auth.authenticate(req.get("authorization")).address !== principal.address) {
            throw new HttpError(401, "UNAUTHORIZED", "Sign in to continue.");
          }
        },
      });
      res.json(AgentStateViewSchema.parse(view));
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) evictVerifiedMembership(multisig, principal.address);
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "AGENT_RUN_FAILED", "The agent action could not be completed. Try again shortly.");
    }
  });

  // ---- Agent run audit log ----

  router.get("/squadrons/:multisig/agent/runs", requireOfferedSquadron, requireSquadronMember, (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const limit = parseLimitQuery(singleQuery(req.query.limit));
    const before = singleQuery(req.query.before);
    if (before !== undefined && !RUN_ID_RE.test(before)) {
      throw new HttpError(400, "INVALID_BEFORE", "Enter a valid run id for the before cursor.");
    }
    const runs = host
      ? host.listRuns(multisig, {
          ...(limit !== undefined ? { limit } : {}),
          ...(before !== undefined ? { before } : {}),
        })
      : [];
    res.json(AgentRunRecordSchema.array().parse(runs));
  });

  router.get("/squadrons/:multisig/agent/runs/:runId", requireOfferedSquadron, requireSquadronMember, (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const runId = req.params.runId;
    if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) {
      throw new HttpError(400, "INVALID_RUN_ID", "Enter a valid run id.");
    }
    const record = host ? host.getRun(multisig, runId) : null;
    if (!record) throw new HttpError(404, "RUN_NOT_FOUND", "No agent run with that id exists for this squadron.");
    res.json(AgentRunRecordSchema.parse(record));
  });

  // ---- Agent briefings (AGT-06) ----

  router.get("/squadrons/:multisig/agent/briefings/latest", requireOfferedSquadron, requireSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const briefing = host ? await host.latestBriefing(multisig) : null;
    if (!briefing) throw new HttpError(404, "BRIEFING_NOT_FOUND", "No briefing has been stored for this squadron.");
    res.json(BriefingResponseSchema.parse(briefing));
  });

  router.get("/squadrons/:multisig/agent/briefings", requireOfferedSquadron, requireSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const limit = parseLimitQuery(singleQuery(req.query.limit));
    const before = singleQuery(req.query.before);
    if (before !== undefined && !BRIEFING_ID_RE.test(before)) {
      throw new HttpError(400, "INVALID_BEFORE", "Enter a valid briefing id for the before cursor.");
    }
    const briefings = host
      ? await host.listBriefings(multisig, {
          ...(limit !== undefined ? { limit } : {}),
          ...(before !== undefined ? { before } : {}),
        })
      : [];
    res.json(BriefingListResponseSchema.parse(briefings));
  });

  router.get("/squadrons/:multisig/agent/briefings/:briefingId", requireOfferedSquadron, requireSquadronMember, async (req, res) => {
    const multisig = parseMultisig(req.params.multisig);
    const briefingId = req.params.briefingId;
    if (typeof briefingId !== "string" || !BRIEFING_ID_RE.test(briefingId)) {
      throw new HttpError(400, "INVALID_BRIEFING_ID", "Enter a valid briefing id.");
    }
    const briefing = host ? await host.getBriefing(multisig, briefingId) : null;
    if (!briefing) throw new HttpError(404, "BRIEFING_NOT_FOUND", "No briefing with that id exists for this squadron.");
    res.json(BriefingResponseSchema.parse(briefing));
  });

  return router;
}

export { AGENT_NOT_OFFERED_CODE, AGENT_NOT_OFFERED_MESSAGE, AGENT_NOT_OFFERED_STATUS };
