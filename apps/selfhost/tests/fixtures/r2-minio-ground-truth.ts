/**
 * MinIO ground-truth responses captured 2026-10-26 on the Mac PoC host by
 * Task 36 (bucket `mosoo-file`,
 * run-id prefix `p3-audit/cap-2026-10-26T14-35-25/`).
 *
 * Each response body/headers below is the verbatim text MinIO returned on the
 * wire (with `authorization`/`x-amz-security-token`/`x-amz-content-sha256`
 * stripped, per the audit doc). The run-id prefix is included in every key so
 * a typo cannot silently match a non-audit key.
 *
 * The Maps are keyed the way `makeRecordingFetch` consumes them:
 * `"METHOD pathname"` → `Response | (() => Response)`. Function values are
 * used for bodies that may be consumed more than once (PUT/GET bodies), so
 * each call gets a fresh Response.
 *
 * Any entry whose body was hand-authored (no direct capture exists for the
 * scenario) is marked `// hand-authored, not captured` in the source.
 */

const RUN_ID = "p3-audit/cap-2026-10-26T14-35-25";
const A_KEY = `${RUN_ID}/a.txt`;
const B_KEY = `${RUN_ID}/deep/b.txt`;
const COPY_KEY = `${RUN_ID}/copy-of-a.txt`;
const MISSING_KEY = `${RUN_ID}/does-not-exist`;
const MISSING_DEL_KEY = `${RUN_ID}/does-not-exist-either`;

const A_ETAG = '"524de1b32151ad3377b3160974aba657"';
const A_ETAG_UNQUOTED = "524de1b32151ad3377b3160974aba657";
const B_ETAG = '"31210a09a822af9e57b401439cbd9b05"';
const B_ETAG_UNQUOTED = "31210a09a822af9e57b401439cbd9b05";

/** Captured ListBucketResult XML for `prefix=RUN_ID` (no delimiter). */
const LIST_DEEP_XML =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  "<ListBucketResult>" +
  "<Name>mosoo-file</Name>" +
  `<Prefix>${RUN_ID}</Prefix>` +
  "<KeyCount>2</KeyCount>" +
  "<MaxKeys>1000</MaxKeys>" +
  "<IsTruncated>false</IsTruncated>" +
  `<Contents><Key>${A_KEY}</Key>` +
  `<ETag>${A_ETAG}</ETag>` +
  "<Size>7</Size>" +
  "<StorageClass>STANDARD</StorageClass></Contents>" +
  `<Contents><Key>${B_KEY}</Key>` +
  `<ETag>${B_ETAG}</ETag>` +
  "<Size>7</Size>" +
  "<StorageClass>STANDARD</StorageClass></Contents>" +
  "</ListBucketResult>";

/**
 * Hand-authored ListBucketResult XML with CommonPrefixes — needed for the
 * delimiter / delimitedPrefixes assertion (R8). MinIO did not exercise this
 * path in the capture (no delimiter was sent), so the body below is
 * hand-authored, not captured. Structure mirrors MinIO's real response shape
 * for `GET /bucket?list-type=2&delimiter=/`.
 */
// hand-authored, not captured
const LIST_DELIMITED_XML =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  "<ListBucketResult>" +
  "<Name>mosoo-file</Name>" +
  `<Prefix>${RUN_ID}/</Prefix>` +
  "<Delimiter>/</Delimiter>" +
  "<KeyCount>1</KeyCount>" +
  "<MaxKeys>1000</MaxKeys>" +
  "<IsTruncated>false</IsTruncated>" +
  `<Contents><Key>${RUN_ID}/a.txt</Key>` +
  `<ETag>${A_ETAG}</ETag>` +
  "<Size>7</Size>" +
  "<StorageClass>STANDARD</StorageClass></Contents>" +
  `<CommonPrefixes><Prefix>${RUN_ID}/deep/</Prefix></CommonPrefixes>` +
  "</ListBucketResult>";

/** Captured PUT response for `a.txt` (200 OK, etag header, empty body). */
export const putA: Map<string, Response | (() => Response)> = new Map([
  [
    `PUT /mosoo-file/${A_KEY}`,
    () =>
      new Response("", {
        status: 200,
        headers: {
          etag: A_ETAG,
          "content-length": "0",
          "x-amz-request-id": "18E21B08A321217E",
        },
      }),
  ],
]);

/** Captured PUT response for `deep/b.txt`. */
export const putB: Map<string, Response | (() => Response)> = new Map([
  [`PUT /mosoo-file/${B_KEY}`, () => new Response("", { status: 200, headers: { etag: B_ETAG } })],
]);

/** Captured LIST response for `prefix=RUN_ID` (no delimiter, both keys returned). */
export const listDeep: Map<string, Response | (() => Response)> = new Map([
  ["GET /mosoo-file", () => new Response(LIST_DEEP_XML, { status: 200 })],
]);

/** Hand-authored LIST response for `prefix=RUN_ID/`, `delimiter=/`. */
// hand-authored, not captured
export const listDelimited: Map<string, Response | (() => Response)> = new Map([
  ["GET /mosoo-file", () => new Response(LIST_DELIMITED_XML, { status: 200 })],
]);

/** Captured HEAD miss (404 absorbed by bucket.head → null). */
export const headMissing: Map<string, Response | (() => Response)> = new Map([
  [
    `HEAD /mosoo-file/${MISSING_KEY}`,
    () =>
      new Response("", {
        status: 404,
        headers: { "x-minio-error-code": "NoSuchKey" },
      }),
  ],
]);

/** Captured DELETE miss (204 No Content; bucket.delete swallows silently). */
export const deleteMissing: Map<string, Response | (() => Response)> = new Map([
  [`DELETE /mosoo-file/${MISSING_DEL_KEY}`, () => new Response("", { status: 204 })],
]);

/** Captured GET response for `a.txt` (200, body "hello-a"). */
export const getA: Map<string, Response | (() => Response)> = new Map([
  [
    `GET /mosoo-file/${A_KEY}`,
    () =>
      new Response("hello-a", {
        status: 200,
        headers: {
          "content-type": "text/plain",
          "content-length": "7",
          etag: A_ETAG,
          "last-modified": "Mon, 26 Oct 2026 14:35:25 GMT",
        },
      }),
  ],
]);

/** Captured PUT for copy-of-a.txt (bytes re-PUT; etag identical to source). */
export const putCopy: Map<string, Response | (() => Response)> = new Map([
  [
    `PUT /mosoo-file/${COPY_KEY}`,
    () => new Response("", { status: 200, headers: { etag: A_ETAG } }),
  ],
]);

/** Captured HEAD for copy-of-a.txt. */
export const headCopy: Map<string, Response | (() => Response)> = new Map([
  [
    `HEAD /mosoo-file/${COPY_KEY}`,
    () =>
      new Response("", {
        status: 200,
        headers: {
          "content-type": "text/plain",
          "content-length": "7",
          etag: A_ETAG,
        },
      }),
  ],
]);

/**
 * Combined ground-truth map covering the full capture run. Tests that exercise
 * multiple verbs in sequence should use this map; single-verb tests can use
 * the per-verb exports above for tighter failure isolation.
 *
 * Keys with the same `"METHOD pathname"` cannot coexist — there is only one
 * `GET /mosoo-file` list response in this run (the captured response for
 * `prefix=RUN_ID`, no delimiter).
 */
export const fullRun: Map<string, Response | (() => Response)> = new Map([
  ...putA,
  ...putB,
  ...listDeep,
  ...headMissing,
  ...deleteMissing,
  ...getA,
  ...putCopy,
  ...headCopy,
]);

export const GROUND_TRUTH_META = {
  runId: RUN_ID,
  bucket: "mosoo-file",
  capturedAt: "2026-10-26T14:35:25",
  host: "<user>@<POC_HOST>",
  keys: {
    a: A_KEY,
    b: B_KEY,
    copy: COPY_KEY,
    missing: MISSING_KEY,
    missingDel: MISSING_DEL_KEY,
  },
  etags: {
    a: { quoted: A_ETAG, unquoted: A_ETAG_UNQUOTED },
    b: { quoted: B_ETAG, unquoted: B_ETAG_UNQUOTED },
  },
} as const;
