import suffixData from './public-suffixes.json' with { type: 'json' };

// ICANN boundaries keep private hosting platforms grouped under their operator's
// registrable domain. This is domain separation, not proof of upstream ownership.
const rules = new Set(suffixData.rules);

export function verificationEndpoint(endpoint: string): { endpoint: string; domain: string } {
  const url = new URL(endpoint);
  const hostname = url.hostname.replace(/\.$/, '');
  const ipv4 = /^(?:\d+\.){3}\d+$/.test(hostname);
  const ipv6 = hostname.startsWith('[');
  const loopback = hostname === 'localhost' || hostname === '[::1]' || (ipv4 && hostname.startsWith('127.'));
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('Signing RPC endpoints require HTTPS (except loopback)');
  }
  if (ipv4 || ipv6 || hostname === 'localhost') return { endpoint, domain: hostname };

  const labels = hostname.split('.');
  let suffixLength = 1; // PSL's implicit wildcard covers unknown TLDs.
  for (let i = 0; i < labels.length; i++) {
    const suffix = labels.slice(i).join('.');
    if (rules.has(`!${suffix}`)) {
      suffixLength = labels.length - i - 1;
      break;
    }
    if (rules.has(suffix)) suffixLength = Math.max(suffixLength, labels.length - i);
    if (i > 0 && rules.has(`*.${suffix}`)) suffixLength = Math.max(suffixLength, labels.length - i + 1);
  }
  if (labels.length <= suffixLength) throw new Error('Verification requires independent registrable RPC domains');
  return { endpoint, domain: labels.slice(-suffixLength - 1).join('.') };
}

export type EndpointPairCheck = { ok: true; domains: [string, string] } | { ok: false; problem: 'invalid' | 'insecure' | 'sameDomain' };

/**
 * The check `SolanaRpc.readVerified` applies to a pair of signing endpoints, without network access: each is a
 * valid URL, HTTPS unless loopback, under a registrable domain, and the two registrable domains differ.
 */
export function checkEndpointPair(first: string, second: string): EndpointPairCheck {
  const domains: string[] = [];
  for (const endpoint of [first, second]) {
    let url: URL;
    try { url = new URL(endpoint); } catch { return { ok: false, problem: 'invalid' }; }
    try { domains.push(verificationEndpoint(url.href).domain); }
    catch (error) {
      return { ok: false, problem: error instanceof Error && /HTTPS/.test(error.message) ? 'insecure' : 'invalid' };
    }
  }
  if (domains[0] === domains[1]) return { ok: false, problem: 'sameDomain' };
  return { ok: true, domains: [domains[0]!, domains[1]!] };
}
