// Child-process acceptance transport. No listener, real endpoint or transaction send.
import { signature, transaction, status, failure } from './fixtures.mjs';
globalThis.fetch = async (url, options) => {
  if (String(url) !== 'https://rpc.invalid/') throw new Error('unexpected endpoint in acceptance test');
  const request = JSON.parse(options.body);
  if (!['getSignatureStatuses', 'getTransaction'].includes(request.method)) throw new Error('write method attempted');
  const known = request.method === 'getSignatureStatuses' ? request.params[0][0] === signature : request.params[0] === signature;
  const result = request.method === 'getSignatureStatuses' ? { value: [known ? status(failure) : null] } : known ? transaction(failure) : null;
  return Response.json({ jsonrpc: '2.0', id: request.id, result });
};
