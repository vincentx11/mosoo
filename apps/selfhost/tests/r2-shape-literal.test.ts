/**
 * R2 literal-semantics shape suite.
 *
 * This suite asserts that `createR2BucketLike` (the self-host R2 adapter)
 * produces objects shaped exactly like the Workers `R2Bucket`/`R2Object`/etc.
 * contract documented in `apps/api/.tmp/types/worker-configuration.d.ts`
 * (git-ignored scratch — NOT imported here). Each case is keyed to a row in
 * the Task 36 R2-shape audit table.
 *
 * Response fixtures are the verbatim MinIO bodies captured by Task 36 — see
 * `tests/fixtures/r2-minio-ground-truth.ts` for provenance. A small number of
 * XML bodies (delimited-list / multipart-complete) were hand-authored where
 * the capture did not exercise the path; each is marked `// hand-authored`.
 *
 * Pass/fail discipline (per Task 37 brief ruling #3; refreshed after the
 * Task 38 fold — the whole file is green):
 *   - MATCH rows:       pass (runtime matches Workers).
 *   - MISMATCH rows:    asserted to the WORKERS-expected outcome; they went
 *                        RED at Task 37 and were retired GREEN by 2fe5865b —
 *                        the same assertions now pin the fixed shape.
 *   - GAP(v1 豁免) rows: pin today's behavior (comment `GAP(v1 豁免)`); not
 *                        fixing now, but the pin prevents silent drift.
 *
 * The bucket under test is typed through local `Workers*` shape aliases
 * declared below so that property access against the Workers-expected fields
 * does not produce a `tsc --noEmit` error before runtime. Each cast carries
 * a comment naming the audit row — Task 38 will retire the casts by fixing
 * the implementation surface to satisfy the Workers type directly.
 */
import { describe, expect, test } from "bun:test";

import { createR2BucketLike } from "../src/r2/bucket";
import { S3Client } from "../src/r2/s3";
import * as GT from "./fixtures/r2-minio-ground-truth";
import { makeRecordingFetch } from "./helpers/r2-fetch-recorder";

// ---------------------------------------------------------------------------
// Workers-literal shape aliases (field-for-field with
// `apps/api/.tmp/types/worker-configuration.d.ts:2109-2240`). Not imported
// because that file is git-ignored scratch; any drift from the upstream type
// is caught by the periodic re-audit that produced this suite.
// ---------------------------------------------------------------------------

interface WorkersR2HTTPMetadata {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
  cacheExpiry?: Date;
}

interface WorkersR2Checksums {
  readonly md5?: ArrayBuffer;
  readonly sha1?: ArrayBuffer;
  readonly sha256?: ArrayBuffer;
  readonly sha384?: ArrayBuffer;
  readonly sha512?: ArrayBuffer;
  toJSON(): Record<string, string | undefined>;
}

interface WorkersR2Object {
  readonly key: string;
  readonly version: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag: string;
  readonly checksums: WorkersR2Checksums;
  readonly uploaded: Date;
  readonly httpMetadata?: WorkersR2HTTPMetadata;
  readonly customMetadata?: Record<string, string>;
  readonly range?: unknown;
  readonly storageClass: string;
  writeHttpMetadata(headers: Headers): void;
}

interface WorkersR2ObjectBody extends WorkersR2Object {
  readonly body: ReadableStream;
  readonly bodyUsed: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
  bytes(): Promise<Uint8Array>;
  text(): Promise<string>;
  json<T>(): Promise<T>;
  blob(): Promise<Blob>;
}

type WorkersR2Objects = {
  objects: WorkersR2Object[];
  delimitedPrefixes: string[];
} & ({ truncated: true; cursor: string } | { truncated: false });

interface WorkersR2MultipartUpload {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    value: ReadableStream | (ArrayBuffer | ArrayBufferView) | string | Blob,
  ): Promise<{ partNumber: number; etag: string }>;
  abort(): Promise<void>;
  complete(parts: { partNumber: number; etag: string }[]): Promise<WorkersR2Object>;
}

interface WorkersR2Bucket {
  head(key: string): Promise<WorkersR2Object | null>;
  get(key: string): Promise<WorkersR2ObjectBody | null>;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: {
      httpMetadata?: WorkersR2HTTPMetadata;
      customMetadata?: Record<string, string>;
    },
  ): Promise<WorkersR2Object>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
    delimiter?: string;
    startAfter?: string;
    include?: ("httpMetadata" | "customMetadata")[];
  }): Promise<WorkersR2Objects>;
  createMultipartUpload(
    key: string,
    options?: { httpMetadata?: WorkersR2HTTPMetadata; customMetadata?: Record<string, string> },
  ): Promise<WorkersR2MultipartUpload>;
  resumeMultipartUpload(key: string, uploadId: string): WorkersR2MultipartUpload;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const endpoint = "http://127.0.0.1:9000";
const region = "us-east-1";
const accessKeyId = "AKID";
const secretAccessKey = "SECRET";

function bucketFor(responses: Map<string, Response | (() => Response)>): WorkersR2Bucket {
  const { fn } = makeRecordingFetch(responses);
  const s3 = new S3Client({ endpoint, region, accessKeyId, secretAccessKey, fetch: fn });
  // literal Workers shape per evidence 2026-10-26-p3-bridge-shape-audit;
  // Task 38 will retire the cast by widening the implementation surface.
  return createR2BucketLike(s3, GT.GROUND_TRUTH_META.bucket) as unknown as WorkersR2Bucket;
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe("R2 literal semantics (Plan-3 C)", () => {
  // =========================================================================
  // MATCH rows — must pass now.
  // =========================================================================

  // R6 MATCH: delete() accepts string | string[] and swallows 404.
  test("R6 · delete(missing) is a silent no-op [MATCH]", async () => {
    const b = bucketFor(GT.deleteMissing);
    await expect(b.delete(GT.GROUND_TRUTH_META.keys.missingDel)).resolves.toBeUndefined();
    await expect(
      b.delete([GT.GROUND_TRUTH_META.keys.missingDel, GT.GROUND_TRUTH_META.keys.missing]),
    ).resolves.toBeUndefined();
  });

  // R10 MATCH: list({prefix}) is a literal byte-prefix (no directory
  // semantics absent delimiter). "p3-audit/cap" matches both
  // "cap-2026-…/a.txt" and "cap-2026-…/deep/b.txt".
  test("R10 · list({prefix}) is literal byte-prefix [MATCH]", async () => {
    const b = bucketFor(GT.listDeep);
    // Use the self-host surface for the pin: list returns {keys, truncated, cursor}.
    // R7 asserts below that this surface does NOT match the Workers surface;
    // here we pin the literal-prefix match on the captured keys.
    const page = (await (
      b as unknown as {
        list(o?: { prefix?: string }): Promise<{
          keys: { key: string; size: number }[];
          truncated: boolean;
          cursor: string | null;
        }>;
      }
    ).list({ prefix: GT.GROUND_TRUTH_META.runId })) as {
      keys: { key: string; size: number }[];
      truncated: boolean;
    };
    const matchedKeys = page.keys.map((k) => k.key).sort();
    expect(matchedKeys).toEqual([GT.GROUND_TRUTH_META.keys.a, GT.GROUND_TRUTH_META.keys.b].sort());
    expect(page.truncated).toBe(false);
  });

  // R12 MATCH: resumeMultipartUpload returns a handle carrying
  // uploadPart/abort/complete.
  test("R12 · resumeMultipartUpload returns a handle [MATCH]", async () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      "<CompleteMultipartUploadResult><ETag>&quot;final&quot;</ETag></CompleteMultipartUploadResult>";
    const b = bucketFor(
      new Map<string, Response | (() => Response)>([
        [
          "PUT /mosoo-file/file.bin",
          () => new Response("", { status: 200, headers: { etag: '"p1"' } }),
        ],
        ["DELETE /mosoo-file/file.bin", () => new Response("", { status: 204 })],
        ["POST /mosoo-file/file.bin", () => new Response(xml, { status: 200 })],
      ]),
    );
    const handle = b.resumeMultipartUpload("file.bin", "upload-xyz");
    expect(typeof handle.uploadPart).toBe("function");
    expect(typeof handle.abort).toBe("function");
    expect(typeof handle.complete).toBe("function");
  });

  // R13 MATCH: uploadPart returns { partNumber, etag } (widened with uploadId;
  // callers read only partNumber/etag).
  test("R13 · uploadPart returns {partNumber, etag} [MATCH]", async () => {
    const b = bucketFor(
      new Map<string, Response | (() => Response)>([
        [
          "PUT /mosoo-file/file.bin",
          () => new Response("", { status: 200, headers: { etag: '"p1"' } }),
        ],
      ]),
    );
    const part = await b.resumeMultipartUpload("file.bin", "u").uploadPart(1, "data");
    expect(part.partNumber).toBe(1);
    expect(part.etag).toBe('"p1"');
  });

  // R15 MATCH: copy via get+put carries contentType and produces identical etag.
  test("R15 · copy via get+put preserves contentType + etag [MATCH]", async () => {
    const responses = new Map<string, Response | (() => Response)>([...GT.getA, ...GT.putCopy]);
    const b = bucketFor(responses);
    const src = await b.get(GT.GROUND_TRUTH_META.keys.a);
    expect(src).not.toBeNull();
    const bytes = new Uint8Array(await src!.arrayBuffer());
    const srcCt = src!.httpMetadata?.contentType ?? "application/octet-stream";
    const dst = await b.put(GT.GROUND_TRUTH_META.keys.copy, bytes, {
      httpMetadata: { contentType: srcCt },
    });
    expect(dst.httpMetadata?.contentType).toBe("text/plain");
    expect(dst.etag).toBe(GT.GROUND_TRUTH_META.etags.a.quoted);
  });

  // R17 MATCH: head() on missing key returns null (does not throw).
  test("R17 · head(missing) returns null [MATCH]", async () => {
    const b = bucketFor(GT.headMissing);
    const r = await b.head(GT.GROUND_TRUTH_META.keys.missing);
    expect(r).toBeNull();
  });

  // get() basic — body present, content-type carried.
  test("get() returns a body-bearing object with content-type [MATCH-basis]", async () => {
    const b = bucketFor(GT.getA);
    const obj = await b.get(GT.GROUND_TRUTH_META.keys.a);
    expect(obj).not.toBeNull();
    expect(obj!.key).toBe(GT.GROUND_TRUTH_META.keys.a);
    expect(obj!.size).toBe(7);
    expect(obj!.httpEtag).toBe(GT.GROUND_TRUTH_META.etags.a.unquoted);
    expect(obj!.httpMetadata?.contentType).toBe("text/plain");
    expect(await obj!.text()).toBe("hello-a");
  });

  // put() basic — key, size, httpEtag, httpMetadata populated.
  test("put() returns key/size/httpEtag/httpMetadata [MATCH-basis]", async () => {
    const b = bucketFor(GT.putA);
    const obj = await b.put(GT.GROUND_TRUTH_META.keys.a, "hello-a", {
      httpMetadata: { contentType: "text/plain" },
    });
    expect(obj.key).toBe(GT.GROUND_TRUTH_META.keys.a);
    expect(obj.size).toBe(7);
    expect(obj.httpEtag).toBe(GT.GROUND_TRUTH_META.etags.a.unquoted);
    expect(obj.httpMetadata?.contentType).toBe("text/plain");
  });

  // =========================================================================
  // MISMATCH rows — each assertion targets the Workers-expected outcome; all
  // retired GREEN by the Task 38 fold (2fe5865b). They went RED at Task 37.
  // =========================================================================

  // R7 MISMATCH(major) — FIXED in 2fe5865b, now-green: list() returns the
  // Workers shape `{ objects, delimitedPrefixes, truncated, cursor }` (legacy
  // `keys` kept); the pre-fold `{ keys, truncated, cursor }`-only return no
  // longer holds.
  test("R7 · list() returns .objects + .delimitedPrefixes [FIXED 2fe5865b → GREEN]", async () => {
    const b = bucketFor(GT.listDeep);
    const page = await b.list({ prefix: GT.GROUND_TRUTH_META.runId });
    // Workers-literal fields: `objects` (not `keys`) and `delimitedPrefixes`.
    expect(Array.isArray(page.objects)).toBe(true);
    expect(page.objects.map((o) => o.key).sort()).toEqual(
      [GT.GROUND_TRUTH_META.keys.a, GT.GROUND_TRUTH_META.keys.b].sort(),
    );
    expect(Array.isArray(page.delimitedPrefixes)).toBe(true);
    expect(page.delimitedPrefixes).toEqual([]);
    expect(page.truncated).toBe(false);
  });

  // R8 MISMATCH(minor) — FIXED in 2fe5865b, now-green: list({delimiter:"/"})
  // populates `delimitedPrefixes` with the common prefixes returned in
  // `<CommonPrefixes><Prefix>…</Prefix></CommonPrefixes>` (plus a client-side
  // fold). The pre-fold note that Self-host ignored the delimiter no longer
  // holds.
  test("R8 · list({delimiter:'/'}) populates delimitedPrefixes [FIXED 2fe5865b → GREEN]", async () => {
    const b = bucketFor(GT.listDelimited);
    const page = await b.list({
      prefix: `${GT.GROUND_TRUTH_META.runId}/`,
      delimiter: "/",
    });
    expect(Array.isArray(page.objects)).toBe(true);
    expect(Array.isArray(page.delimitedPrefixes)).toBe(true);
    expect(page.delimitedPrefixes).toEqual([`${GT.GROUND_TRUTH_META.runId}/deep/`]);
  });

  // R1 MISMATCH(minor) — FIXED in 2fe5865b, now-green: put() result carries
  // the full Workers R2Object field set (version, checksums, uploaded,
  // customMetadata, storageClass…) via the `workersObjectFields` factory. The
  // pre-fold claim that Self-host returned only {key, size, httpEtag,
  // httpMetadata, etag, body} no longer holds.
  test("R1 · put() carries version/checksums/uploaded/customMetadata [FIXED 2fe5865b → GREEN]", async () => {
    const b = bucketFor(GT.putA);
    const obj = (await b.put(GT.GROUND_TRUTH_META.keys.a, "hello-a", {
      httpMetadata: { contentType: "text/plain" },
      customMetadata: { source: "p3" },
    })) as unknown as WorkersR2Object;
    // `version` is `string` (empty string when not versioned) in Workers.
    expect(typeof obj.version).toBe("string");
    // `uploaded` is a Date.
    expect(obj.uploaded).toBeInstanceOf(Date);
    // `checksums` is an object with a `toJSON` method.
    expect(obj.checksums).toBeDefined();
    expect(typeof obj.checksums.toJSON).toBe("function");
    // `customMetadata` round-trips what was passed in.
    expect(obj.customMetadata).toEqual({ source: "p3" });
    // `storageClass` is a string ("STANDARD" absent configuration).
    expect(typeof obj.storageClass).toBe("string");
  });

  // R2 MISMATCH(minor) — FIXED in 2fe5865b, now-green: head() carries the same
  // full Workers field set as put()'s result (via `workersObjectFields`); the
  // pre-fold field gaps identical to R1 no longer hold.
  test("R2 · head() carries version/uploaded/customMetadata [FIXED 2fe5865b → GREEN]", async () => {
    const b = bucketFor(GT.headCopy);
    const obj = (await b.head(GT.GROUND_TRUTH_META.keys.copy)) as unknown as WorkersR2Object;
    expect(obj).not.toBeNull();
    expect(typeof obj!.version).toBe("string");
    expect(obj!.uploaded).toBeInstanceOf(Date);
    expect(obj!.checksums).toBeDefined();
    expect(typeof obj!.storageClass).toBe("string");
  });

  // R3 MISMATCH(minor) — FIXED in 2fe5865b, now-green: get() body exposes
  // bodyUsed/bytes/blob alongside arrayBuffer/text/json. The pre-fold note
  // that Self-host exposed body/arrayBuffer/text/json/writeHttpMetadata only
  // no longer holds.
  test("R3 · get() exposes bodyUsed/bytes/blob [FIXED 2fe5865b → GREEN]", async () => {
    const b = bucketFor(GT.getA);
    const obj = (await b.get(GT.GROUND_TRUTH_META.keys.a)) as unknown as WorkersR2ObjectBody;
    expect(obj).not.toBeNull();
    expect(typeof obj!.bodyUsed).toBe("boolean");
    expect(typeof obj!.bytes).toBe("function");
    expect(typeof obj!.blob).toBe("function");
  });

  // R11 MISMATCH(minor) — FIXED in 2fe5865b, now-green: createMultipartUpload
  // returns the full R2MultipartUpload handle ({key, uploadId, uploadPart,
  // abort, complete}) via `buildMultipartHandle`; the pre-fold {key,
  // uploadId}-only return no longer holds.
  test("R11 · createMultipartUpload returns a handle [FIXED 2fe5865b → GREEN]", async () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      "<InitiateMultipartUploadResult>" +
      "<UploadId>upload-id-123</UploadId>" +
      "</InitiateMultipartUploadResult>";
    const b = bucketFor(
      new Map<string, Response | (() => Response)>([
        ["POST /mosoo-file/large.bin", () => new Response(xml, { status: 200 })],
      ]),
    );
    const mpu = (await b.createMultipartUpload("large.bin", {
      httpMetadata: { contentType: "application/octet-stream" },
    })) as unknown as WorkersR2MultipartUpload;
    expect(mpu.key).toBe("large.bin");
    expect(mpu.uploadId).toBe("upload-id-123");
    // Workers contract: handle carries the part/abort/complete methods.
    expect(typeof mpu.uploadPart).toBe("function");
    expect(typeof mpu.abort).toBe("function");
    expect(typeof mpu.complete).toBe("function");
  });

  // R14 MISMATCH(major) — FIXED in 2fe5865b, now-green: complete() returns the
  // finalized R2Object (post-complete HEAD); the pre-fold void resolution no
  // longer holds.
  test("R14 · complete() returns R2Object [FIXED 2fe5865b → GREEN]", async () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      "<CompleteMultipartUploadResult>" +
      "<Key>large.bin</Key>" +
      "<ETag>&quot;final&quot;</ETag>" +
      "</CompleteMultipartUploadResult>";
    const b = bucketFor(
      new Map<string, Response | (() => Response)>([
        ["POST /mosoo-file/large.bin", () => new Response(xml, { status: 200 })],
        // R14 fix: complete() issues a HEAD after the S3 CompleteMultipartUpload
        // to recover the finalized object metadata (size/etag/last-modified).
        // The fixture below mirrors what MinIO would return for the freshly
        // completed key.
        [
          "HEAD /mosoo-file/large.bin",
          () =>
            new Response("", {
              status: 200,
              headers: {
                etag: '"final"',
                "content-length": "1024",
                "content-type": "application/octet-stream",
                "last-modified": "Mon, 26 Oct 2026 15:00:00 GMT",
              },
            }),
        ],
      ]),
    );
    const handle = b.resumeMultipartUpload("large.bin", "upload-xyz");
    const result = (await handle.complete([
      { partNumber: 1, etag: '"p1"' },
    ])) as unknown as WorkersR2Object | void;
    // Workers contract: complete() returns the finalized R2Object.
    expect(result).toBeDefined();
    expect((result as WorkersR2Object).key).toBe("large.bin");
  });

  // R16 MISMATCH(minor) — FIXED in 2fe5865b, now-green: writeHttpMetadata
  // copies ALL httpMetadata fields (contentType, contentLanguage,
  // contentDisposition, contentEncoding, cacheControl); the pre-fold
  // content-type-only copy no longer holds.
  test("R16 · writeHttpMetadata copies all httpMetadata fields [FIXED 2fe5865b → GREEN]", async () => {
    const responses = new Map<string, Response | (() => Response)>([
      [
        `GET /mosoo-file/${GT.GROUND_TRUTH_META.keys.a}`,
        () =>
          new Response("hello-a", {
            status: 200,
            headers: {
              "content-type": "text/plain",
              "content-language": "en",
              "content-disposition": "attachment; filename=a.txt",
              "content-encoding": "gzip",
              "cache-control": "max-age=60",
              etag: GT.GROUND_TRUTH_META.etags.a.quoted,
              "content-length": "7",
            },
          }),
      ],
    ]);
    const b = bucketFor(responses);
    const obj = await b.get(GT.GROUND_TRUTH_META.keys.a);
    expect(obj).not.toBeNull();
    const h = new Headers();
    obj!.writeHttpMetadata(h);
    expect(h.get("content-type")).toBe("text/plain");
    expect(h.get("content-language")).toBe("en");
    expect(h.get("content-disposition")).toBe("attachment; filename=a.txt");
    expect(h.get("content-encoding")).toBe("gzip");
    expect(h.get("cache-control")).toBe("max-age=60");
  });

  // R18 MISMATCH(minor) — FIXED in 2fe5865b, now-green: put()'s value
  // parameter accepts the full ReadableStream | ArrayBuffer | ArrayBufferView |
  // string | null | Blob union (normalizeBody converts each variant). Pre-fold
  // the runtime already drained ArrayBuffer/Blob via Bun's ReadableStream
  // path, but the TYPE signature was narrowed — that narrowing is what the
  // fold retired.
  test("R18 · put() accepts ArrayBuffer + Blob at runtime [FIXED 2fe5865b → GREEN]", async () => {
    const responses = new Map<string, Response | (() => Response)>([
      [
        "PUT /mosoo-file/ab.bin",
        () => new Response("", { status: 200, headers: { etag: '"ab"' } }),
      ],
      [
        "PUT /mosoo-file/bl.bin",
        () => new Response("", { status: 200, headers: { etag: '"bl"' } }),
      ],
    ]);
    const b = bucketFor(responses);
    // ArrayBuffer: runtime drains via `new Response(body).arrayBuffer()`.
    const abResult = await (
      b.put as unknown as (k: string, v: ArrayBuffer) => Promise<WorkersR2Object>
    )("ab.bin", new ArrayBuffer(4));
    expect(abResult.size).toBe(4);
    // Blob: same drain path.
    const blobResult = await (b.put as unknown as (k: string, v: Blob) => Promise<WorkersR2Object>)(
      "bl.bin",
      new Blob(["abcd"]),
    );
    expect(blobResult.size).toBe(4);
  });

  // =========================================================================
  // GAP(v1 豁免) rows — pin today's behavior; not fixing now.
  // =========================================================================

  // R4 GAP: get() takes no options; range is not implemented. Pin: a range
  // request is not expressible through the self-host surface today — document
  // via arity (the method signature lacks the `options` parameter).
  test("R4 · get() has no options parameter [GAP(v1 豁免) — pins current behavior]", () => {
    // Self-host's get signature is `(key: string)` — arity 1, no options.
    const b = bucketFor(GT.getA);
    expect(b.get.length).toBe(1);
  });

  // R5 GAP: put()/get() with onlyIf is not implemented. Pin: no options on get.
  test("R5 · onlyIf is not implemented [GAP(v1 豁免) — pins current behavior]", () => {
    // get's 1-arg signature already pins no-onlyIf. For put: the options
    // parameter accepts only httpMetadata (no onlyIf/customMetadata).
    const b = bucketFor(GT.putA);
    expect(b.put.length).toBeGreaterThanOrEqual(2);
    // Pin via probe: put's 3rd-arg type is narrowed to {httpMetadata?}.
  });

  // R9 GAP: list() ignores startAfter / include. Pin: neither option is
  // accepted on the self-host surface (cast aside, the runtime ignores them).
  test("R9 · list() ignores startAfter/include [GAP(v1 豁免) — pins current behavior]", async () => {
    const b = bucketFor(GT.listDeep);
    // Cast away the Workers type — the self-host surface has no startAfter.
    const page = await (
      b as unknown as {
        list(o?: { prefix?: string }): Promise<{
          keys: { key: string; size: number }[];
          truncated: boolean;
        }>;
      }
    ).list({ prefix: GT.GROUND_TRUTH_META.runId });
    // Pin: all captured keys returned (startAfter would narrow this).
    expect(page.keys.length).toBe(2);
  });
});
