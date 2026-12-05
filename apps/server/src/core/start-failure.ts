// The line printed when the server fails to start. Error messages and stacks can carry credentials
// (provider URLs, keys in configuration), so only the error's class name and its `code` are shown,
// and only when each is a short identifier: letters, digits and underscore, at most 40 characters.
const SHORT_IDENTIFIER = /^[A-Za-z0-9_]{1,40}$/;

export function startFailureLine(error: unknown): string {
  const parts: string[] = [];
  if (typeof error === "object" && error !== null) {
    const ctor: unknown = Object.getPrototypeOf(error)?.constructor;
    const className = typeof ctor === "function" ? ctor.name : undefined;
    if (typeof className === "string" && SHORT_IDENTIFIER.test(className)) parts.push(`class=${className}`);
    const code: unknown = (error as { code?: unknown }).code;
    if (typeof code === "string" && SHORT_IDENTIFIER.test(code)) parts.push(`code=${code}`);
  }
  const detail = parts.length > 0 ? ` (${parts.join(" ")})` : "";
  return `OpenSquadron server failed to start${detail}. Check configuration, database permissions and port allocation.`;
}
