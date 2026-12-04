/**
 * Public configuration of the landing page. Every value comes from the build environment and a
 * link that is not set is absent from the page; nothing here has a default.
 *
 *   VITE_LANDING_SQUADRON  address of the squadron the landing page shows
 *   VITE_REPO_URL          the source repository
 *   VITE_APK_URL           the Android build
 */
export interface LandingLinks {
  squadron?: string;
  repo?: string;
  apk?: string;
}

/** An https address, or nothing. Anything else (a script, a relative path, a typo) is left out. */
export function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text === "") return undefined;
  try {
    const url = new URL(text);
    return url.protocol === "https:" && url.hostname !== "" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

export function readLinks(env: Record<string, unknown>): LandingLinks {
  const out: LandingLinks = {};
  const squadron = typeof env.VITE_LANDING_SQUADRON === "string" ? env.VITE_LANDING_SQUADRON.trim() : "";
  if (squadron !== "") out.squadron = squadron;
  const repo = httpsUrl(env.VITE_REPO_URL);
  if (repo) out.repo = repo;
  const apk = httpsUrl(env.VITE_APK_URL);
  if (apk) out.apk = apk;
  return out;
}
