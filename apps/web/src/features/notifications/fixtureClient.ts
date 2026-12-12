/** Development builds only: a Telegram link that completes a few seconds after the code is made. */
import type { LinkStatus, NotifyClient } from "./client.ts";

export function createFixtureClient(options: { scope: string; linkAfterMs?: number; handle?: string }): NotifyClient {
  const after = options.linkAfterMs ?? 3000;
  const handle = options.handle ?? "@halyard_ops";
  const KEY = `opensquadron.dev.telegram.${options.scope}`;
  const stored = () => {
    try {
      return window.localStorage.getItem(KEY) === "linked";
    } catch {
      return false;
    }
  };
  const store = (on: boolean) => {
    try {
      if (on) window.localStorage.setItem(KEY, "linked");
      else window.localStorage.removeItem(KEY);
    } catch {
      // Storage unavailable: the link lasts for this page only.
    }
  };
  let linked = stored();
  let startedAt = 0;
  const state = (): LinkStatus => (linked ? { linked: true, handle } : { linked: false });
  return {
    preview: true,
    status: async () => state(),
    startLink: async () => {
      startedAt = Date.now();
      return { code: "K7Q2-M9XD", botUrl: "https://t.me/OpenSquadronBot" };
    },
    checkLink: async () => {
      if (!linked && startedAt > 0 && Date.now() - startedAt >= after) {
        linked = true;
        store(true);
      }
      return state();
    },
    sendTest: async () => ({ delivered: linked }),
    unlink: async () => {
      linked = false;
      startedAt = 0;
      store(false);
    },
  };
}
