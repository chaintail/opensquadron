/** Test-only bundle injection: dependencies and the builder share the browser Buffer implementation. */
export { Buffer } from 'buffer/index.js';
export const process = { env: {} };
