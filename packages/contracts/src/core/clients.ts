/**
 * v1.3. Paired AI clients (screen S27): the MCP clients a member has signed in, with their scope and last call.
 * The OAuth registration itself stays in the agentic contracts (`OAuthClientRegistration`).
 */
import { z } from "zod";
import { AddressSchema, UnixMsSchema } from "./base.ts";
import type { Address, UnixMs } from "./base.ts";

// ---- types ----

/** The MCP scopes, the same names as `McpScope` of the agentic contracts. */
export type PairedClientScope = "read" | "write";

export interface PairedClient {
  /** OAuth `client_id`, or the access-code id in local mode. */
  clientId: string;
  /** The client's `client_name`, or the host of its first redirect URI when it gave none. */
  name: string;
  /** `oauth`: signed in with the wallet on a hosted server. `local`: an access code on a local server. */
  mode: "oauth" | "local";
  /** The member key the client acts for. */
  key: Address;
  scopes: PairedClientScope[];
  pairedAt: UnixMs;
  /** Time of the last tool call; `null` before the first. */
  lastCallAt: UnixMs | null;
}
/** The S27 list: every client paired with the signed-in member, newest pairing first. */
export type PairedClientList = PairedClient[];

// ---- runtime constants ----

export const PAIRED_CLIENT_SCOPES = ["read", "write"] as const satisfies readonly PairedClientScope[];

// ---- schemas ----

export const PairedClientScopeSchema = z.enum(PAIRED_CLIENT_SCOPES);
export const PairedClientSchema = z.object({
  clientId: z.string().min(1),
  name: z.string().min(1),
  mode: z.enum(["oauth", "local"]),
  key: AddressSchema,
  scopes: z.array(PairedClientScopeSchema).min(1),
  pairedAt: UnixMsSchema,
  lastCallAt: UnixMsSchema.nullable(),
});
export const PairedClientListSchema = z.array(PairedClientSchema);
