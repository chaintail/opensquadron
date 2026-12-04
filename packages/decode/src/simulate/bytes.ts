import { Buffer as BrowserBuffer } from 'buffer/index.js';

// Select the browser implementation explicitly. Its older declarations need the shared Node byte API type.
export const Buffer = BrowserBuffer as unknown as typeof globalThis.Buffer;
