/** Draft terms belong only to the current preview. The shell's back-link
 * bookkeeping must never duplicate a recipient, memo or proposed trade. */
export function previousPage(value: string): string {
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
  const separator = value.search(/[?#]/);
  if (separator < 0) return value;
  const path = value.slice(0, separator);
  const url = new URL(value, "https://local.invalid");
  const terms = /^\/s\/[^/]+\/(send|swap|draft|positions|hedge)\/?$/.test(path);
  if (path.endsWith("/draft") || (terms && (url.hash || url.searchParams.has("d") || url.searchParams.has("expiresAt")))) {
    return path;
  }
  return value;
}

export function scrubPrevious(state: unknown): unknown {
  if (!state || typeof state !== "object" || !("osPrev" in state) || typeof state.osPrev !== "string") return state;
  const prev = previousPage(state.osPrev);
  return prev === state.osPrev ? state : { ...state, osPrev: prev };
}
