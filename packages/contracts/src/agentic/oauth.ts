/**
 * Scopes and OAuth 2.1 bodies of the remote MCP endpoint (PLAN section 3.8). The login page is
 * "connect wallet and Sign In With Solana"; the token is bound to that key, and every tool call checks the
 * key is a member of the squadron it names. Local mode uses a bearer token instead and needs no OAuth server.
 * Field names follow RFC 9728, RFC 8414, RFC 7591 and RFC 6749.
 */
import { z } from "zod";
import { AddressSchema } from "../core/index.ts";
import type { Address } from "../core/index.ts";

// ---- types ----

/** `read`: the nine read tools and the three drafts. `write`: `submit_proposal`. */
export type McpScope = "read" | "write";
export interface OAuthProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported: McpScope[];
  bearer_methods_supported: "header"[];
  resource_name?: string;
}
export interface OAuthAuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes_supported: McpScope[];
  response_types_supported: "code"[];
  grant_types_supported: ("authorization_code" | "refresh_token")[];
  code_challenge_methods_supported: "S256"[];
  token_endpoint_auth_methods_supported: "none"[];
}
export interface OAuthClientRegistrationRequest {
  redirect_uris: string[];
  client_name?: string;
  token_endpoint_auth_method?: "none";
  grant_types?: ("authorization_code" | "refresh_token")[];
  response_types?: "code"[];
  scope?: string;
}
export interface OAuthClientRegistration {
  client_id: string;
  client_id_issued_at: number;
  redirect_uris: string[];
  client_name?: string;
  token_endpoint_auth_method: "none";
  grant_types: ("authorization_code" | "refresh_token")[];
  response_types: "code"[];
}
export interface OAuthTokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token?: string;
  /** Space-separated `McpScope`s. */
  scope: string;
}
export interface OAuthError {
  error: string;
  error_description?: string;
}
/** Who a token speaks for, as the MCP host sees it after verification. */
export interface McpPrincipal {
  key: Address;
  scopes: McpScope[];
  mode: "oauth" | "local";
}

// ---- runtime constants ----

export const MCP_SCOPES = ["read", "write"] as const satisfies readonly McpScope[];
export const MCP_ENDPOINT_PATH = "/mcp";
export const OAUTH_PATHS = {
  protectedResource: "/.well-known/oauth-protected-resource",
  authorizationServer: "/.well-known/oauth-authorization-server",
  register: "/oauth/register",
  authorize: "/oauth/authorize",
  token: "/oauth/token",
} as const;

// ---- schemas ----

const GrantType = z.enum(["authorization_code", "refresh_token"]);

export const McpScopeSchema = z.enum(MCP_SCOPES);
export const OAuthProtectedResourceMetadataSchema = z.object({
  resource: z.url(),
  authorization_servers: z.array(z.url()).min(1),
  scopes_supported: z.array(McpScopeSchema),
  bearer_methods_supported: z.array(z.literal("header")),
  resource_name: z.string().optional(),
});
export const OAuthAuthorizationServerMetadataSchema = z.object({
  issuer: z.url(),
  authorization_endpoint: z.url(),
  token_endpoint: z.url(),
  registration_endpoint: z.url().optional(),
  scopes_supported: z.array(McpScopeSchema),
  response_types_supported: z.array(z.literal("code")),
  grant_types_supported: z.array(GrantType),
  code_challenge_methods_supported: z.array(z.literal("S256")),
  token_endpoint_auth_methods_supported: z.array(z.literal("none")),
});
export const OAuthClientRegistrationRequestSchema = z.object({
  redirect_uris: z.array(z.url()).min(1),
  client_name: z.string().max(200).optional(),
  token_endpoint_auth_method: z.literal("none").optional(),
  grant_types: z.array(GrantType).optional(),
  response_types: z.array(z.literal("code")).optional(),
  scope: z.string().optional(),
});
export const OAuthClientRegistrationSchema = z.object({
  client_id: z.string().min(1),
  client_id_issued_at: z.int().nonnegative(),
  redirect_uris: z.array(z.url()).min(1),
  client_name: z.string().optional(),
  token_endpoint_auth_method: z.literal("none"),
  grant_types: z.array(GrantType),
  response_types: z.array(z.literal("code")),
});
export const OAuthTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.literal("Bearer"),
  expires_in: z.int().positive(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string(),
});
export const OAuthErrorSchema = z.object({ error: z.string().min(1), error_description: z.string().optional() });
export const McpPrincipalSchema = z.object({ key: AddressSchema, scopes: z.array(McpScopeSchema), mode: z.enum(["oauth", "local"]) });
