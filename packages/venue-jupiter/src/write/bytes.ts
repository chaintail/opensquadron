import { Buffer as BrowserBuffer } from 'buffer/index.js';

// Use the installed browser implementation explicitly so the package root loads without a Buffer global.
// Its declarations predate Node 24's Buffer type. Only the common byte operations are used here.
export const Buffer = BrowserBuffer as unknown as typeof globalThis.Buffer;
