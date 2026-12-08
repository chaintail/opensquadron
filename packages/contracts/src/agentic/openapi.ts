/**
 * The OpenAPI 3.1 document for the policy, agent and MCP routes of PLAN section 4.3
 * (`packages/contracts/openapi-agentic.yaml`). Components hold the agentic schemas and every core schema
 * they reach, so the document stands alone.
 */
import { ADDRESS_PATTERN } from "../core/index.ts";
import { allJsonSchemas, closure } from "./jsonschema.ts";
import type { JsonObject } from "./jsonschema.ts";
import { MCP_ENDPOINT_PATH, MCP_SCOPES, OAUTH_PATHS } from "./oauth.ts";
import { AGENTIC_SCHEMA_NAMES } from "./registry.ts";
import { RUN_ID_PATTERN } from "./run.ts";

export const AGENTIC_API_VERSION = "1.0.0";

const PREFIX = "#/components/schemas/";
const ref = (name: string): JsonObject => ({ $ref: `${PREFIX}${name}` });
const arrayOf = (name: string): JsonObject => ({ type: "array", items: ref(name) });

function body(schema: JsonObject, description: string, mime = "application/json"): JsonObject {
  return { description, content: { [mime]: { schema } } };
}
const errors: JsonObject = { default: body(ref("ApiError"), "Error") };
const oauthErrors: JsonObject = { default: body(ref("OAuthError"), "OAuth error") };

const multisig: JsonObject = {
  name: "multisig",
  in: "path",
  required: true,
  description: "Squads multisig address",
  schema: { type: "string", pattern: ADDRESS_PATTERN },
};
const member = [{ memberSession: [] }];

function op(o: {
  id: string;
  summary: string;
  tag: string;
  security?: JsonObject[];
  parameters?: JsonObject[];
  requestBody?: JsonObject;
  responses: JsonObject;
  oauth?: boolean;
}): JsonObject {
  return {
    operationId: o.id,
    summary: o.summary,
    tags: [o.tag],
    "x-cut": 3,
    ...(o.security ? { security: o.security } : {}),
    ...(o.parameters ? { parameters: o.parameters } : {}),
    ...(o.requestBody ? { requestBody: o.requestBody } : {}),
    responses: { ...o.responses, ...(o.oauth ? oauthErrors : errors) },
  };
}

export function agenticOpenApi(): JsonObject {
  const defs = allJsonSchemas((n) => `${PREFIX}${n}`);
  const schemas: JsonObject = {};
  for (const n of closure([...AGENTIC_SCHEMA_NAMES, "ApiError", "JsonRpcRequest", "JsonRpcResponse"], defs, PREFIX)) schemas[n] = defs[n];

  return {
    openapi: "3.1.0",
    info: {
      title: "OpenSquadron server API, agentic",
      version: AGENTIC_API_VERSION,
      description:
        "Policy, agent and MCP routes (contracts-agentic-v1). The agent key holds Initiate only: it proposes and never approves or executes. Policies are member-signed; the server stores and evaluates them but cannot write one.",
      license: { name: "AGPL-3.0-only", identifier: "AGPL-3.0-only" },
    },
    jsonSchemaDialect: "https://json-schema.org/draft/2020-12/schema",
    servers: [{ url: "/" }],
    tags: [{ name: "policy" }, { name: "agent" }, { name: "mcp" }, { name: "oauth" }],
    paths: {
      "/v1/squadrons/{multisig}/policy": {
        get: op({
          id: "getPolicy",
          summary: "The squadron's current member-signed policy",
          tag: "policy",
          parameters: [multisig],
          responses: { "200": body(ref("Policy"), "Policy"), "404": body(ref("ApiError"), "No policy yet") },
        }),
        put: op({
          id: "putPolicy",
          summary: "Store a new policy version signed by a member; the hash and the signature are checked before it is stored",
          tag: "policy",
          security: member,
          parameters: [multisig],
          requestBody: { required: true, ...body(ref("Policy"), "Signed policy") },
          responses: {
            "200": body(ref("Policy"), "Stored"),
            "400": body(ref("ApiError"), "Hash does not match the body"),
            "403": body(ref("ApiError"), "Signer is not a member, or the signature does not verify"),
            "409": body(ref("ApiError"), "Version is not above the stored version"),
          },
        }),
      },
      "/v1/squadrons/{multisig}/agent": {
        get: op({
          id: "getAgent",
          summary: "The squadron's agent member, if one was created",
          tag: "agent",
          parameters: [multisig],
          responses: { "200": body(ref("AgentView"), "Agent"), "404": body(ref("ApiError"), "No agent") },
        }),
        post: op({
          id: "postAgent",
          summary: "Create the agent key and return the addMember config action (Initiate only) for the members to propose",
          tag: "agent",
          security: member,
          parameters: [multisig],
          requestBody: { required: false, ...body(ref("AgentCreateRequest"), "Label and duties") },
          responses: { "201": body(ref("AgentCreated"), "Created"), "409": body(ref("ApiError"), "The squadron already has an agent") },
        }),
        patch: op({
          id: "patchAgent",
          summary: "Pause, resume, change duties, or start one run now",
          tag: "agent",
          security: member,
          parameters: [multisig],
          requestBody: { required: true, ...body(ref("AgentPatch"), "Change") },
          responses: { "200": body(ref("AgentView"), "Agent after the change") },
        }),
      },
      "/v1/squadrons/{multisig}/agent/runs": {
        get: op({
          id: "getAgentRuns",
          summary: "Agent run records, newest first",
          tag: "agent",
          security: member,
          parameters: [
            multisig,
            { name: "limit", in: "query", required: false, description: "Most records to return", schema: { type: "integer", minimum: 1, maximum: 100 } },
            { name: "before", in: "query", required: false, description: "Return runs older than this run id", schema: { type: "string", pattern: RUN_ID_PATTERN } },
          ],
          responses: { "200": body(arrayOf("AgentRunRecord"), "Runs") },
        }),
      },
      "/v1/squadrons/{multisig}/agent/runs/{runId}": {
        get: op({
          id: "getAgentRun",
          summary: "One agent run record",
          tag: "agent",
          security: member,
          parameters: [multisig, { name: "runId", in: "path", required: true, description: "Run id", schema: { type: "string", pattern: RUN_ID_PATTERN } }],
          responses: { "200": body(ref("AgentRunRecord"), "Run") },
        }),
      },
      [MCP_ENDPOINT_PATH]: {
        post: op({
          id: "postMcp",
          summary: "MCP over stateless Streamable HTTP; tools are compiled from mcp/opensquadron-tools.json",
          tag: "mcp",
          security: [{ mcpOAuth: ["read"] }, { mcpOAuth: ["read", "write"] }, { localToken: [] }],
          requestBody: { required: true, ...body({ oneOf: [ref("JsonRpcRequest"), arrayOf("JsonRpcRequest")] }, "JSON-RPC message or batch") },
          responses: {
            "200": body({ oneOf: [ref("JsonRpcResponse"), arrayOf("JsonRpcResponse")] }, "JSON-RPC response"),
            "202": { description: "Notification accepted" },
            "401": { description: "No valid token; WWW-Authenticate names the protected-resource metadata" },
          },
        }),
      },
      [OAUTH_PATHS.protectedResource]: {
        get: op({ id: "getProtectedResource", summary: "Protected-resource metadata (RFC 9728)", tag: "oauth", oauth: true, responses: { "200": body(ref("OAuthProtectedResourceMetadata"), "Metadata") } }),
      },
      [OAUTH_PATHS.authorizationServer]: {
        get: op({ id: "getAuthorizationServer", summary: "Authorization-server metadata (RFC 8414)", tag: "oauth", oauth: true, responses: { "200": body(ref("OAuthAuthorizationServerMetadata"), "Metadata") } }),
      },
      [OAUTH_PATHS.register]: {
        post: op({
          id: "postOAuthRegister",
          summary: "Dynamic client registration (RFC 7591); public clients only",
          tag: "oauth",
          oauth: true,
          requestBody: { required: true, ...body(ref("OAuthClientRegistrationRequest"), "Client metadata") },
          responses: { "201": body(ref("OAuthClientRegistration"), "Registered") },
        }),
      },
      [OAUTH_PATHS.authorize]: {
        get: op({
          id: "getOAuthAuthorize",
          summary: "Login page: connect a wallet and Sign In With Solana; the code is bound to that key",
          tag: "oauth",
          oauth: true,
          parameters: ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"].map((name) => ({
            name,
            in: "query",
            required: !["state", "scope", "resource"].includes(name),
            schema: { type: "string" },
          })),
          responses: { "200": body({ type: "string" }, "Login page", "text/html"), "302": { description: "Redirect to the client with a code" } },
        }),
      },
      [OAUTH_PATHS.token]: {
        post: op({
          id: "postOAuthToken",
          summary: "Exchange a code (PKCE S256) or a refresh token",
          tag: "oauth",
          oauth: true,
          requestBody: {
            required: true,
            ...body(
              {
                type: "object",
                properties: Object.fromEntries(
                  ["grant_type", "code", "redirect_uri", "client_id", "code_verifier", "refresh_token", "resource"].map((k) => [k, { type: "string" }]),
                ),
                required: ["grant_type", "client_id"],
                additionalProperties: false,
              },
              "Token request",
              "application/x-www-form-urlencoded",
            ),
          },
          responses: { "200": body(ref("OAuthTokenResponse"), "Token") },
        }),
      },
    },
    components: {
      securitySchemes: {
        memberSession: { type: "http", scheme: "bearer", description: "Session token from POST /v1/session" },
        mcpOAuth: {
          type: "oauth2",
          flows: {
            authorizationCode: {
              authorizationUrl: OAUTH_PATHS.authorize,
              tokenUrl: OAUTH_PATHS.token,
              refreshUrl: OAUTH_PATHS.token,
              scopes: Object.fromEntries(MCP_SCOPES.map((s) => [s, s === "read" ? "Read squadrons and draft proposals" : "Submit a confirmed draft through the agent member"])),
            },
          },
        },
        localToken: { type: "http", scheme: "bearer", description: "Bearer token configured for local mode (stdio needs none)" },
      },
      schemas,
    },
  };
}
