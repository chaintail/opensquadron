/**
 * Development builds only: paired apps held in memory for this page. A spec shapes the case with
 * `window.__mcpCase` before the page loads (see e2e/scenarios.ts); a plain `npm run dev` gets one
 * paired ChatGPT.
 */
import type { PairedClient } from "@opensquadron/contracts";
import type { McpClient, NewCode } from "./client.ts";

export interface FixtureCase {
  clients?: PairedClient[];
  /** Milliseconds a read takes; `"never"` leaves it pending. */
  listDelay?: number | "never";
  /** Reads fail from the first one, or after the first `n` reads that worked. */
  listFails?: boolean | { after: number };
  removeFails?: boolean;
  createFails?: boolean;
  /** Milliseconds a removal takes. */
  removeDelay?: number;
}

const KEY = "4Nd1mBQtrMJVYVfKGmTKgSdVSLX5oiGYJs6uHCsLC6dQ";
const MINUTE = 60_000;

export function fixtureApps(now = Date.now()): PairedClient[] {
  return [
    { clientId: "client-chatgpt", name: "ChatGPT", mode: "oauth", key: KEY, scopes: ["read", "write"], pairedAt: Date.UTC(2026, 11, 3, 14, 2), lastCallAt: now - 2 * MINUTE },
  ];
}

export function fixtureCode(now = Date.now()): PairedClient {
  return { clientId: "code-1", name: "Access code", mode: "local", key: KEY, scopes: ["read"], pairedAt: now, lastCallAt: null };
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createFixtureClient(options: FixtureCase = {}): McpClient {
  let clients = (options.clients ?? fixtureApps()).map((c) => ({ ...c, scopes: [...c.scopes] }));
  let reads = 0;
  return {
    list: async () => {
      reads += 1;
      if (options.listDelay === "never") return new Promise<PairedClient[]>(() => undefined);
      if (options.listDelay) await wait(options.listDelay);
      const fails = options.listFails === true || (typeof options.listFails === "object" && reads > options.listFails.after);
      if (fails) throw new Error("Offline");
      return clients.map((c) => ({ ...c }));
    },
    remove: async (id) => {
      if (options.removeDelay) await wait(options.removeDelay);
      if (options.removeFails) throw new Error("Server answered 500");
      clients = clients.filter((c) => c.clientId !== id);
    },
    createCode: async (): Promise<NewCode> => {
      if (options.createFails) throw new Error("Server answered 500");
      const client = fixtureCode();
      clients = [client, ...clients];
      return { client, code: "K7Q2-M9XD-4TPB" };
    },
  };
}

declare global {
  interface Window {
    __mcpCase?: FixtureCase;
  }
}

/** The development client for this page: a spec's case when it set one. */
export function pageFixtureClient(): McpClient {
  return createFixtureClient(typeof window === "undefined" ? {} : (window.__mcpCase ?? {}));
}
