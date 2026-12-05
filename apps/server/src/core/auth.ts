import { createPublicKey, verify } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { AddressSchema, SessionRequestSchema } from "@opensquadron/contracts";
import type { SessionResponse } from "@opensquadron/contracts";
import type { Request, RequestHandler, Response } from "express";
import { decodeBase58 } from "./base58.ts";
import type { ServerConfig } from "./config.ts";
import { HttpError } from "./errors.ts";
import type { MemberReader } from "./membership.ts";
import { Store } from "./store.ts";
import type { SessionPrincipal } from "./store.ts";

// SIWS ABNF: https://github.com/phantom/sign-in-with-solana#abnf-message-format
// This service requires the binding, freshness and replay fields; the remaining fields are optional.
const messagePattern = /^(?<domain>[^\s]+) wants you to sign in with your Solana account:\n(?<address>[1-9A-HJ-NP-Za-km-z]{32,44})(?:\n\n(?<statement>[^\r\n]+))?\n\nURI: (?<uri>[^\r\n]+)\nVersion: 1\nChain ID: (?<chainId>[^\r\n]+)\nNonce: (?<nonce>[A-Za-z0-9]{8,128})\nIssued At: (?<issuedAt>[^\r\n]+)(?:\nExpiration Time: (?<expirationTime>[^\r\n]+))?(?:\nNot Before: (?<notBefore>[^\r\n]+))?(?:\nRequest ID: [^\r\n]*)?(?:\nResources:(?:\n- [^\s]+)+)?$/;
const datePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const unauthorized = () => new HttpError(401, "INVALID_SESSION", "Sign in with your wallet to continue.");
const invalidProof = () => new HttpError(401, "INVALID_SIGN_IN", "The sign-in proof is invalid or has expired.");

function timestamp(value: string): number {
  const ms = Date.parse(value);
  if (!datePattern.test(value) || !Number.isSafeInteger(ms)) throw invalidProof();
  return ms;
}

export interface VerifiedSignInProof {
  address: string;
  nonce: string;
  proofExpiresAt: number;
  sessionExpiresAt: number;
}

export interface AuthHooks {
  onMembershipDenied?: (req: Request, address: string, multisig: string) => void;
}

export class Auth {
  private config: ServerConfig;
  private store: Store;
  private now: () => number;
  private readMember: MemberReader;
  private hooks: AuthHooks;
  constructor(
    config: ServerConfig,
    store: Store,
    readMember: MemberReader,
    now: () => number = Date.now,
    hooks: AuthHooks = {},
  ) {
    this.config = config; this.store = store; this.readMember = readMember; this.now = now; this.hooks = hooks;
  }

  /** Verifies SIWS structure, domain/URI/chain binding, freshness and Ed25519 signature without mutating storage. */
  verifyProof(input: unknown): VerifiedSignInProof {
    const parsed = SessionRequestSchema.safeParse(input);
    if (!parsed.success || parsed.data.message.length > 8192) throw new HttpError(400, "INVALID_REQUEST", "A wallet address, signed message and signature are required.");
    const { address, message, signature } = parsed.data;
    const fields = messagePattern.exec(message)?.groups;
    // JS '$' can match before a final newline. Exact byte length also rejects trailing text.
    if (!fields || message.endsWith("\n")) throw invalidProof();
    const now = this.now();
    let proofExpiresAt: number;
    let sessionExpiresAt = now + this.config.sessionTtlMs;
    try {
      const origin = new URL(this.config.siwsOrigin);
      const uri = new URL(fields.uri!);
      if (fields.domain !== origin.host || fields.address !== address || uri.origin !== origin.origin || uri.username || uri.password
        || ![this.config.siwsChainId, `solana:${this.config.siwsChainId}`].includes(fields.chainId!)) throw invalidProof();
      const issuedAt = timestamp(fields.issuedAt!);
      // Small clock skew is allowed for issuance, never for expiration or not-before.
      if (issuedAt > now + 30_000 || issuedAt <= now - this.config.siwsMaxAgeMs) throw invalidProof();
      proofExpiresAt = issuedAt + this.config.siwsMaxAgeMs;
      if (fields.expirationTime) {
        const expiration = timestamp(fields.expirationTime);
        if (expiration <= now || expiration <= issuedAt) throw invalidProof();
        proofExpiresAt = Math.min(proofExpiresAt, expiration);
        sessionExpiresAt = Math.min(sessionExpiresAt, expiration);
      }
      if (fields.notBefore && timestamp(fields.notBefore) > now) throw invalidProof();
      const publicKey = new PublicKey(address).toBuffer();
      if (!PublicKey.isOnCurve(publicKey)) throw invalidProof();
      const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), publicKey]), format: "der", type: "spki" });
      const bytes = decodeBase58(signature);
      if (bytes.length !== 64 || !verify(null, Buffer.from(message, "utf8"), key, bytes)) throw invalidProof();
    } catch { throw invalidProof(); }
    return { address, nonce: fields.nonce!, proofExpiresAt, sessionExpiresAt };
  }

  /** Atomically consumes the nonce of an already-verified SIWS proof and issues a session token. */
  issueVerifiedSession(verified: VerifiedSignInProof): SessionResponse {
    const session = this.store.issueSession(verified.address, verified.nonce, verified.proofExpiresAt, verified.sessionExpiresAt);
    if (!session) throw new HttpError(401, "SIGN_IN_REPLAYED", "This sign-in proof has already been used.");
    return session;
  }

  exchange(input: unknown): SessionResponse {
    return this.issueVerifiedSession(this.verifyProof(input));
  }

  authenticate(header: string | undefined): SessionPrincipal {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header ?? "");
    const principal = match ? this.store.session(match[1]!, this.now()) : null;
    if (!principal) throw unauthorized();
    return principal;
  }

  requireSession: RequestHandler = (req, res, next) => {
    try { res.locals.session = this.authenticate(req.get("authorization")); next(); }
    catch (error) { next(error); }
  };

  /** Mount on every privileged call. selectMultisig must select the resource being changed. */
  requireMember(selectMultisig: (req: Request) => unknown): RequestHandler {
    return async (req, res, next) => {
      try {
        const session = this.authenticate(req.get("authorization"));
        const parsed = AddressSchema.safeParse(selectMultisig(req));
        if (!parsed.success) throw new HttpError(400, "INVALID_MULTISIG", "A squadron address is required.");
        try { new PublicKey(parsed.data); } catch { throw new HttpError(400, "INVALID_MULTISIG", "A squadron address is required."); }
        let member;
        try { member = await this.readMember(parsed.data, session.address); }
        catch { throw new HttpError(503, "MEMBERSHIP_UNAVAILABLE", "Squadron membership could not be checked."); }
        if (!member || member.key !== session.address) {
          this.hooks.onMembershipDenied?.(req, session.address, parsed.data);
          throw new HttpError(403, "NOT_A_MEMBER", "Your wallet is not a member of this squadron.");
        }
        // A provider call may outlast a nearly expired session.
        if (session.expiresAt <= this.now()) throw unauthorized();
        res.locals.session = session; res.locals.member = member; next();
      } catch (error) { next(error); }
    };
  }
}

export function sessionFrom(res: Response): SessionPrincipal {
  const session = res.locals.session as SessionPrincipal | undefined;
  if (!session) throw unauthorized();
  return session;
}
