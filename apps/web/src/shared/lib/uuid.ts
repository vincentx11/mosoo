// Browsers expose `crypto.randomUUID` only in secure contexts (HTTPS or
// localhost) — a plain-http LAN self-host is NOT one, so direct calls crash
// with "crypto.randomUUID is not a function" (hit on /environment 2026-10-21).
// `crypto.getRandomValues` is NOT secure-context-gated, so this helper keeps
// working everywhere: native UUID when available, v4 from random bytes
// otherwise. Same shape as the analytics id fallback.
export function generateUUID(): string {
  const cryptoObject = globalThis.crypto;

  if (typeof cryptoObject.randomUUID === "function") {
    return cryptoObject.randomUUID();
  }

  const bytes = new Uint8Array(16);
  cryptoObject.getRandomValues(bytes);
  const hex = bytes.reduce((text, byte) => text + byte.toString(16).padStart(2, "0"), "");

  // Version nibble -> 4; variant nibble -> 10xx (8|9|a|b).
  const variant = ((Number.parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}
