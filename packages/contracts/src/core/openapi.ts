/**
 * The OpenAPI 3.1 document for the core routes of PLAN section 4.3 (`packages/contracts/openapi.yaml`).
 * Policy, agent and MCP routes live in `openapi-agentic.yaml`, written with the agentic contracts.
 */
import { coreJsonSchemas } from "./jsonschema.ts";
import type { CoreSchemaName } from "./registry.ts";
import { HISTORY_RANGES } from "./market.ts";
import { ADDRESS_PATTERN, U64_PATTERN, EXACT_PATTERN } from "./base.ts";

export const CORE_API_VERSION = "1.0.0";

type Obj = Record<string, unknown>;

const ref = (name: CoreSchemaName): Obj => ({ $ref: `#/components/schemas/${name}` });
const arrayOf = (name: CoreSchemaName): Obj => ({ type: "array", items: ref(name) });
const mapOf = (name: CoreSchemaName): Obj => ({ type: "object", additionalProperties: ref(name) });

function body(schema: Obj, description: string): Obj {
  return { description, content: { "application/json": { schema } } };
}
const errors: Obj = { default: body(ref("ApiError"), "Error") };

function pathParam(name: string, description: string, pattern: string): Obj {
  return { name, in: "path", required: true, description, schema: { type: "string", pattern } };
}
function queryParam(name: string, description: string, schema: Obj, required = true): Obj {
  return { name, in: "query", required, description, schema };
}

const multisig = pathParam("multisig", "Squads multisig address", ADDRESS_PATTERN);
const monthlySpend = queryParam("monthlySpendUsd", "Monthly spend in USD used for runway", { type: "string", pattern: EXACT_PATTERN }, false);
const session = [{ memberSession: [] }];

function op(o: { id: string; summary: string; tag: string; cut: number | "later"; security?: Obj[]; parameters?: Obj[]; requestBody?: Obj; responses: Obj }): Obj {
  return {
    operationId: o.id,
    summary: o.summary,
    tags: [o.tag],
    "x-cut": o.cut,
    ...(o.security ? { security: o.security } : {}),
    ...(o.parameters ? { parameters: o.parameters } : {}),
    ...(o.requestBody ? { requestBody: o.requestBody } : {}),
    responses: { ...o.responses, ...errors },
  };
}

export function coreOpenApi(): Obj {
  return {
    openapi: "3.1.0",
    info: {
      title: "OpenSquadron server API, core",
      version: CORE_API_VERSION,
      description:
        "Read path only. Valuations, positions, risk and intelligence are projections; a device decides what it signs from its own two-endpoint chain reads. Bodies are the core contracts (contracts-v1).",
      license: { name: "AGPL-3.0-only", identifier: "AGPL-3.0-only" },
    },
    jsonSchemaDialect: "https://json-schema.org/draft/2020-12/schema",
    servers: [{ url: "/" }],
    tags: [
      { name: "system" },
      { name: "rpc" },
      { name: "market" },
      { name: "read" },
      { name: "intel" },
      { name: "session" },
      { name: "devices" },
      { name: "compile" },
    ],
    paths: {
      "/v1/health": {
        get: op({ id: "getHealth", summary: "Version, slot and provider status", tag: "system", cut: 1, responses: { "200": body(ref("HealthResponse"), "Health") } }),
      },
      "/v1/rpc": {
        post: op({
          id: "postRpc",
          summary: "JSON-RPC pass-through: read methods plus sendTransaction and simulateTransaction; rate-limited",
          tag: "rpc",
          cut: 1,
          requestBody: { required: true, ...body({ oneOf: [ref("JsonRpcRequest"), arrayOf("JsonRpcRequest")] }, "One request or a batch") },
          responses: {
            "200": body({ oneOf: [ref("JsonRpcResponse"), arrayOf("JsonRpcResponse")] }, "One response or a batch"),
            "429": body(ref("ApiError"), "Rate limit reached"),
          },
        }),
      },
      "/v1/market/prices": {
        get: op({
          id: "getPrices",
          summary: "Price readings keyed by mint",
          tag: "market",
          cut: 1,
          parameters: [queryParam("mints", "Comma-separated mints; SOL for native SOL", { type: "string", minLength: 1 })],
          responses: { "200": body(mapOf("ReadingExact"), "Readings keyed by the requested mint") },
        }),
      },
      "/v1/market/pools": {
        get: op({
          id: "getPools",
          summary: "Pool liquidity for a mint",
          tag: "market",
          cut: 1,
          parameters: [queryParam("mint", "Token mint", { type: "string", pattern: ADDRESS_PATTERN })],
          responses: { "200": body(arrayOf("PoolLiquidity"), "Pools") },
        }),
      },
      "/v1/market/history": {
        get: op({
          id: "getHistory",
          summary: "Price series for a mint",
          tag: "market",
          cut: 1,
          parameters: [
            queryParam("mint", "Token mint, or SOL", { anyOf: [{ type: "string", pattern: ADDRESS_PATTERN }, { const: "SOL" }] }),
            queryParam("range", "Series range", { type: "string", enum: [...HISTORY_RANGES] }),
          ],
          responses: { "200": body(arrayOf("PricePoint"), "Series, oldest first") },
        }),
      },
      "/v1/market/global": {
        get: op({ id: "getGlobal", summary: "Global market metrics", tag: "market", cut: 2, responses: { "200": body(ref("GlobalMetrics"), "Global metrics") } }),
      },
      "/v1/market/calls": {
        get: op({ id: "getCalls", summary: "Last call per market-data endpoint", tag: "market", cut: 2, responses: { "200": body(arrayOf("CallLogEntry"), "Call log") } }),
      },
      "/v1/squadrons/{multisig}/overview": {
        get: op({
          id: "getOverview",
          summary: "Snapshot, valued balances, NAV, runway, exposure",
          tag: "read",
          cut: 1,
          parameters: [multisig, monthlySpend],
          responses: { "200": body(ref("SquadronOverview"), "Overview") },
        }),
      },
      "/v1/squadrons/{multisig}/positions": {
        get: op({ id: "getPositions", summary: "Perp positions held by the squadron's vaults", tag: "read", cut: 1, parameters: [multisig], responses: { "200": body(arrayOf("PerpPosition"), "Positions") } }),
      },
      "/v1/squadrons/{multisig}/risk": {
        get: op({ id: "getRisk", summary: "Risk figures", tag: "read", cut: 1, parameters: [multisig, monthlySpend], responses: { "200": body(ref("RiskReport"), "Risk report") } }),
      },
      "/v1/squadrons/{multisig}/health": {
        get: op({ id: "getHealthFindings", summary: "Health findings H1 to H7", tag: "read", cut: 1, parameters: [multisig], responses: { "200": body(arrayOf("Finding"), "Findings") } }),
      },
      "/v1/squadrons/{multisig}/proposals/{index}/intel": {
        get: op({
          id: "getIntel",
          summary: "Intelligence findings for a proposal",
          tag: "intel",
          cut: 2,
          parameters: [multisig, pathParam("index", "Transaction index", U64_PATTERN)],
          responses: { "200": body(arrayOf("Finding"), "Findings") },
        }),
      },
      "/v1/session": {
        post: op({
          id: "postSession",
          summary: "Sign In With Solana exchange for a session token",
          tag: "session",
          cut: 1,
          requestBody: { required: true, ...body(ref("SessionRequest"), "Signed message") },
          responses: { "200": body(ref("SessionResponse"), "Session"), "401": body(ref("ApiError"), "Signature not accepted") },
        }),
      },
      "/v1/devices": {
        post: op({
          id: "postDevice",
          summary: "Register a push token, Telegram chat or webhook for a squadron",
          tag: "devices",
          cut: 1,
          security: session,
          requestBody: { required: true, ...body(ref("DeviceRegistration"), "Registration") },
          responses: { "201": body(ref("DeviceRegistered"), "Registered"), "403": body(ref("ApiError"), "Not a member of the squadron") },
        }),
      },
      "/v1/devices/{id}": {
        delete: op({
          id: "deleteDevice",
          summary: "Remove a registration",
          tag: "devices",
          cut: 1,
          security: session,
          parameters: [{ name: "id", in: "path", required: true, description: "Registration id", schema: { type: "string", minLength: 1 } }],
          responses: { "204": { description: "Removed" } },
        }),
      },
      "/v1/compile": {
        post: op({
          id: "postCompile",
          summary: "PreparedTx list for one builder call; every result is verified on the device before signing",
          tag: "compile",
          cut: "later",
          requestBody: { required: true, ...body(ref("CompileRequest"), "Builder kind and its arguments") },
          responses: { "200": body(arrayOf("PreparedTx"), "Transactions in signing order") },
        }),
      },
    },
    components: {
      securitySchemes: { memberSession: { type: "http", scheme: "bearer", description: "Session token from POST /v1/session" } },
      schemas: coreJsonSchemas((n) => `#/components/schemas/${n}`),
    },
  };
}
