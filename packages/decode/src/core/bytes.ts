/** Browser and Node byte conversion, without a Node global or RPC dependency. */
export function encodeBase64(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

export function decodeBase64(text: string): Uint8Array {
  let bytes: Uint8Array;
  try { bytes = Uint8Array.from(atob(text), character => character.charCodeAt(0)); }
  catch { throw new Error("Invalid instruction base64"); }
  if (encodeBase64(bytes) !== text) throw new Error("Invalid instruction base64");
  return bytes;
}

export function encodeHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
