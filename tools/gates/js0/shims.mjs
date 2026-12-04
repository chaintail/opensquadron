import { Buffer } from 'buffer';
// JavaScriptCore has typed arrays and BigInt, but no Web/Node UTF-8 globals.
class TextEncoder {
  encode(value = '') { return Uint8Array.from(Buffer.from(value, 'utf8')); }
  encodeInto(value, target) {
    let read = 0, written = 0;
    for (const point of value) {
      const bytes = this.encode(point);
      if (written + bytes.length > target.length) break;
      target.set(bytes, written); written += bytes.length; read += point.length;
    }
    return { read, written };
  }
}
class TextDecoder {
  constructor(label = 'utf-8', options = {}) {
    if (!['utf-8', 'utf8'].includes(label.toLowerCase())) throw Error('Unsupported UTF-8 decoder options');
    this.fatal = options.fatal ?? false; this.ignoreBOM = options.ignoreBOM ?? false;
  }
  decode(bytes = new Uint8Array()) {
    const raw = bytes instanceof ArrayBuffer ? Buffer.from(bytes) : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let text = raw.toString('utf8');
    if (this.fatal && !Buffer.from(text, 'utf8').equals(raw)) throw TypeError('Invalid UTF-8');
    if (!this.ignoreBOM && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return text;
  }
}
globalThis.Buffer ??= Buffer;
globalThis.TextEncoder ??= TextEncoder;
globalThis.TextDecoder ??= TextDecoder;
function btoa(value) {
  if ([...value].some(c => c.charCodeAt(0) > 255)) throw TypeError('Invalid Latin-1');
  return Buffer.from(value, 'latin1').toString('base64');
}
function atob(value) {
  const text = value.replace(/[\t\n\f\r ]/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 === 1) throw TypeError('Invalid base64');
  return Buffer.from(text, 'base64').toString('latin1');
}
globalThis.btoa ??= btoa;
globalThis.atob ??= atob;
export { Buffer, TextEncoder, TextDecoder, btoa, atob };
