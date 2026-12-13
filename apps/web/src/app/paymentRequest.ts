/**
 * Solana Pay static transfers only. See solana-developers/solana-pay SPEC1.1.md.
 * This reads plain text. It never resolves a URL, touches the form or constructs
 * an instruction. A request becomes input to the usual single-payment proposal.
 */
import type { Address, Exact, U64 } from "@opensquadron/contracts";
import { fromRaw, toRaw } from "@opensquadron/risk";
import { isAddress } from "./address.ts";

export interface PaymentRequest {
  readonly recipient: Address;
  readonly mint: Address | "SOL";
  readonly amount?: Exact;
  /** Text supplied by the requester. Never use as local names or as a proposal memo. */
  readonly label?: string;
  readonly message?: string;
}

type Problem = { ok: false; error: string };
type Result<T> = { ok: true; value: T } | Problem;
const fail = (error: string): Problem => ({ ok: false, error });
const SYSTEM = "11111111111111111111111111111111";
const MAX_UNITS = 18446744073709551615n;
const decimal = /^(?:0|[1-9][0-9]{0,19})(?:\.[0-9]{1,255})?$/;
const privateText = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]/u;
const validKey = (key: string) => key !== SYSTEM && isAddress(key);

export function looksLikePayment(text: string): boolean {
  return /^solana:/i.test(text.trimStart());
}

/** Exact text in human units. A request can never be rounded into another transfer. */
export function paymentAmount(text: string, decimals: number): Result<{ amount: Exact; raw: U64 }> {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)
    return fail("Couldn’t verify the token’s decimal places.");
  if (!decimal.test(text) || text.trim() !== text || !/[1-9]/.test(text))
    return fail("Use a positive amount in decimal notation.");
  if ((text.split(".")[1]?.length ?? 0) > decimals) {
    return fail(decimals === 0 ? "This asset needs a whole number."
      : "This asset allows up to " + decimals + (decimals === 1 ? " decimal place." : " decimal places."));
  }
  try {
    const raw = toRaw(text, decimals, "towardZero");
    if (BigInt(raw) > MAX_UNITS || BigInt(raw) <= 0n) return fail("This amount is outside the transfer range.");
    return { ok: true, value: { amount: fromRaw(raw, decimals), raw } };
  } catch {
    return fail("This amount is outside the transfer range.");
  }
}

function readText(value: string, limit: number): string | null {
  try {
    const text = decodeURIComponent(value.replaceAll("+", " "));
    return text.trim().length > 0 && text.length <= limit && !privateText.test(text) ? text : null;
  } catch { return null; }
}

/** Missing amount leaves the amount blank. Missing mint requests SOL regardless of any previous selection. */
export function readPaymentRequest(input: string): Result<PaymentRequest> {
  if (input.length > 2048) return fail("This payment request is too long.");
  const text = input.trim();
  if (!looksLikePayment(text)) return fail("Use a Solana Pay transfer request.");
  const uri = text.slice(7);
  if (/^(?:https?%3a|https?:|\/\/)/i.test(uri))
    return fail("This link asks a website to build a transaction. Ask for a simple transfer request instead.");
  if (/[\s#\\]/u.test(uri) || privateText.test(uri)) return fail("Check the entire payment request and try again.");
  const separator = uri.indexOf("?");
  const recipient = separator === -1 ? uri : uri.slice(0, separator);
  if (!validKey(recipient)) return fail("This request needs a valid recipient address.");
  const query = separator === -1 ? "" : uri.slice(separator + 1);
  if (separator !== -1 && !query) return fail("The payment request is incomplete.");
  const seen = new Set<string>();
  let mint = "SOL";
  let amount: string | undefined;
  let label: string | undefined;
  let message: string | undefined;
  for (const field of query ? query.split("&") : []) {
    const eq = field.indexOf("=");
    if (eq <= 0 || eq === field.length - 1) return fail("The payment request has an incomplete field.");
    const key = field.slice(0, eq);
    const value = field.slice(eq + 1);
    if (seen.has(key)) return fail("This request repeats a field. Ask for a new request.");
    seen.add(key);
    switch (key) {
      case "amount":
        if (!decimal.test(value) || !/[1-9]/.test(value))
          return fail("A proposal needs a positive amount in decimal notation.");
        amount = value;
        break;
      case "spl-token":
        if (!validKey(value) || value === recipient) return fail("Check the requested token mint and recipient.");
        mint = value;
        break;
      case "label":
      case "message": {
        const decoded = readText(value, key === "label" ? 80 : 240);
        if (!decoded) return fail("The payment request contains unreadable or overly long text.");
        if (key === "label") label = decoded;
        else message = decoded;
        break;
      }
      case "memo":
      case "reference":
        return fail("This request requires a payment memo or reference. OpenSquadron can’t include it in a transfer.");
      default:
        return fail("This request has an unsupported field. Ask for a simple transfer request.");
    }
  }
  if (mint === "SOL" && amount !== undefined) {
    const checked = paymentAmount(amount, 9);
    if (!checked.ok) return checked;
  }
  return { ok: true, value: {
    recipient, mint, ...(amount !== undefined && { amount }),
    ...(label !== undefined && { label }), ...(message !== undefined && { message }),
  } };
}

/** Emit the selected vault owner, never its token account or squadron configuration key.
 * With no network field in a transfer URL, sharing is restricted to mainnet. */
export function makePaymentRequest(input: {
  network: string; recipient: Address; mint: Address | "SOL"; amount: string; decimals: number;
}): Result<string> {
  const { recipient, mint, decimals, amount, network } = input;
  if (network !== "mainnet-beta") return fail("Payment requests are available on Solana Mainnet.");
  if (!validKey(recipient) || (mint !== "SOL" && (!validKey(mint) || mint === recipient)))
    return fail("Choose a valid vault and token.");
  if (mint === "SOL" && decimals !== 9) return fail("Check the SOL decimal places.");
  const checked = paymentAmount(amount, decimals);
  if (!checked.ok) return checked;
  const uri = "solana:" + recipient + "?amount=" + checked.value.amount + (mint === "SOL" ? "" : "&spl-token=" + mint);
  if (uri.length > 213) return fail("This amount won’t fit in a payment QR code.");
  return { ok: true, value: uri };
}
