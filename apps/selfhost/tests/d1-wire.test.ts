import { describe, expect, test } from "bun:test";

import { decodeWireRow, encodeWireParams } from "../src/d1/wire";

describe("wire value transport", () => {
  test("undefined binds as NULL, bigint coerces to number", () => {
    expect(encodeWireParams([undefined, 10n])).toEqual([null, 10]);
  });
  test("Uint8Array round-trips through tagged base64", () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    const encoded = encodeWireParams([bytes]);
    expect(encoded).toEqual([{ $b64: "AAEC/f7/" }]);
    const decoded = decodeWireRow(encoded as never) as unknown[];
    expect(decoded[0]).toBeInstanceOf(Uint8Array);
    expect([...(decoded[0] as Uint8Array)]).toEqual([0, 1, 2, 253, 254, 255]);
  });
  test("rejects unsupported values loudly", () => {
    expect(() => encodeWireParams([{ weird: true }])).toThrow(/unsupported D1 wire value/u);
  });
});
