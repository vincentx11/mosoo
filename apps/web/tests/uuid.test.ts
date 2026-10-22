import { describe, expect, test } from "bun:test";

import { generateUUID } from "../src/shared/lib/uuid";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

describe("generateUUID", () => {
  test("uses crypto.randomUUID when the browser provides it (secure context)", () => {
    const original = globalThis.crypto;
    try {
      globalThis.crypto = {
        randomUUID: () => "00000000-0000-4000-8000-000000000001",
      } as unknown as Crypto;
      expect(generateUUID()).toBe("00000000-0000-4000-8000-000000000001");
    } finally {
      globalThis.crypto = original;
    }
  });

  test("falls back to getRandomValues without randomUUID (plain-http self-host)", () => {
    const original = globalThis.crypto;
    try {
      globalThis.crypto = {
        randomUUID: undefined,
        getRandomValues: (bytes: Uint8Array) => {
          bytes.forEach((_byte, index) => {
            bytes[index] = (index * 16) % 256;
          });
          return bytes;
        },
      } as unknown as Crypto;
      // Deterministic bytes 00 10 20 … f0, version + variant nibbles shaped.
      expect(generateUUID()).toBe("00102030-4050-4070-8090-a0b0c0d0e0f0");
    } finally {
      globalThis.crypto = original;
    }
  });

  test("fallback ids are v4-shaped and distinct", () => {
    const original = globalThis.crypto;
    try {
      globalThis.crypto = {
        getRandomValues: (bytes: Uint8Array) => {
          original.getRandomValues(bytes);
          return bytes;
        },
      } as unknown as Crypto;
      const first = generateUUID();
      const second = generateUUID();
      expect(first).toMatch(UUID_V4);
      expect(second).toMatch(UUID_V4);
      expect(first).not.toBe(second);
    } finally {
      globalThis.crypto = original;
    }
  });
});
