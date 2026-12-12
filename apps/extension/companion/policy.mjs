/** The companion never receives a wallet key or signs. It routes one proposal to one review page. */
export const APP = "https://app.opensquadron.com";
export const APP_PORT = "opensquadron.apps.v1";
export const SITE_PORT = "opensquadron.site.v1";
export const LIFETIME_MS = 15 * 60 * 1000;
const ABC = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function publicKey(value) {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) return null;
  let n = 0n;
  for (const c of value) {
    const digit = ABC.indexOf(c);
    if (digit < 0) return null;
    n = n * 58n + BigInt(digit);
  }
  const result = [];
  for (; n !== 0n; n >>= 8n) result.unshift(Number(n & 255n));
  const zeros = value.match(/^1*/)[0].length;
  return result.length + zeros === 32 ? Array(zeros).fill(0).concat(result) : null;
}

export function reviewer(sender) {
  try {
    const url = new URL(sender.url);
    const path = /^\/s\/([1-9A-HJ-NP-Za-km-z]{32,44})\/apps\/?$/.exec(url.pathname);
    return Boolean(!sender.id && sender.frameId === 0 && sender.documentId && Number.isInteger(sender.tab?.id) &&
      sender.origin === APP && url.origin === APP && !url.username && !url.password && path && publicKey(path[1]));
  } catch { return false; }
}

export function siteOrigin(value) {
  if (typeof value !== "string" || value.length > 512 || /[\s\\]/u.test(value)) return null;
  try {
    const url = new URL(value);
    const host = url.hostname;
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/" ||
        url.hash || url.search || url.origin === APP || url.href !== url.origin + "/" ||
        host.length > 253 || !host.includes(".") || !/\.[a-z][a-z0-9-]+$/.test(host) ||
        host.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    return url.origin;
  } catch { return null; }
}

export function grant(input) {
  const origin = siteOrigin(input?.origin);
  const key = publicKey(input?.address);
  if (!origin || !key || !Number.isInteger(input.index) || input.index < 0 || input.index > 255) return null;
  return Object.freeze({ origin, key, index: input.index, address: input.address });
}

export function siteDocument(sender, session, extensionId) {
  try {
    const url = new URL(sender.url);
    return sender.id === extensionId && sender.frameId === 0 && Boolean(sender.documentId) &&
      sender.tab?.id === session.siteId && sender.origin === session.grant.origin &&
      url.origin === sender.origin && !url.username && !url.password;
  } catch { return false; }
}

export function unsigned(value) {
  if (typeof value !== "string" || value.length < 180 || value.length > 1644) return false;
  try {
    const wire = atob(value);
    // One required signature, all zero, followed by a legacy or v0 message. The app checks
    // canonical encoding, vault, fee payer, permissions, actions and simulation independently.
    if (wire.length < 134 || wire.length > 1232 || value !== btoa(wire) ||
        wire.charCodeAt(0) !== 1 || wire.slice(1, 65) !== "\0".repeat(64)) return false;
    return wire.charCodeAt(65) === 1 || (wire.charCodeAt(65) === 128 && wire.charCodeAt(66) === 1);
  } catch { return false; }
}

export function outcome(value) {
  const index = value?.index;
  if ((value?.status !== "submitted" && value?.status !== "pending") ||
      typeof index !== "string" || !/^[1-9][0-9]{0,19}$/.test(index) || BigInt(index) > 18446744073709551615n) return null;
  return { status: value.status, index };
}
