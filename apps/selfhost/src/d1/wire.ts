export type WireValue = null | string | number | boolean | { $b64: string };
export type WireRow = Record<string, WireValue> | WireValue[];
export interface WireQuery {
  sql: string;
  params: WireValue[];
  mode: "all" | "get" | "run" | "raw";
  columnNames?: boolean;
}
export interface WireEnvelope {
  results: WireRow[];
  meta: { changes: number };
}

export function encodeWireValue(value: unknown): WireValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Uint8Array) {
    return { $b64: Buffer.from(value).toString("base64") };
  }
  if (value instanceof ArrayBuffer) return encodeWireValue(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    return encodeWireValue(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  }
  throw new TypeError(`unsupported D1 wire value: ${typeof value}`);
}

export function encodeWireParams(values: readonly unknown[]): WireValue[] {
  return values.map(encodeWireValue);
}

export function decodeWireValue(value: WireValue): unknown {
  if (value !== null && typeof value === "object")
    return new Uint8Array(Buffer.from(value.$b64, "base64"));
  return value;
}

export function decodeWireRow(row: WireRow): unknown[] | Record<string, unknown> {
  if (Array.isArray(row)) return row.map(decodeWireValue);
  const out: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(row)) out[column] = decodeWireValue(value);
  return out;
}
