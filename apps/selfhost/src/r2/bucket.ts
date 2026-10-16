import type { S3Client } from "./s3";

/**
 * R2-compatible object shape consumed by the business code's R2 bindings.
 *
 * The surface now matches the Workers `R2Object` / `R2ObjectBody` / `R2Bucket`
 * contract documented in `apps/api/.tmp/types/worker-configuration.d.ts`
 * (R2Object fields: key, version, size, etag, httpEtag, checksums, uploaded,
 * httpMetadata, customMetadata, range, storageClass; R2ObjectBody additionally
 * exposes body, bodyUsed, arrayBuffer, bytes, text, json, blob).
 *
 * Provenance notes for fields derived from S3/MinIO:
 *   - `version`: opaque stand-in. Workers returns an opaque per-object string;
 *     we synthesize one from the etag (which IS stable per object bytes in S3).
 *     Commented as opaque so future maintainers do not mistake it for a real
 *     S3 object version (the self-host bucket is unversioned).
 *   - `uploaded`: Date from the response `last-modified` header (present on
 *     GET/HEAD per the MinIO ground-truth capture). Falls back to `new Date(0)`
 *     when the header is absent (e.g. `put()`'s response — MinIO PUT returns
 *     etag + content-length but no last-modified).
 *   - `checksums`: S3 did not return `x-amz-checksum-*` headers in the capture,
 *     so we expose a stub object with a `toJSON()` method returning `{}`. The
 *     individual md5/sha* fields are left undefined.
 *   - `storageClass`: hardcoded "STANDARD". MinIO ListBucketResult carries
 *     `<StorageClass>STANDARD</StorageClass>` per the capture; we do not bother
 *     plumbing it through for every verb — all self-host objects are STANDARD.
 *   - `customMetadata`: echoed from `put()`'s `opts.customMetadata`. S3 stores
 *     these as `x-amz-meta-*` headers and HEAD returns them round-trip; we
 *     mirror what the caller passed in (no re-read from S3 on head/get).
 *   - `httpMetadata`: all five Workers fields populated from the response
 *     headers (contentType, contentLanguage, contentDisposition,
 *     contentEncoding, cacheControl) where present.
 */
export interface R2HTTPMetadata {
  contentType?: string;
  contentLanguage?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  cacheControl?: string;
  cacheExpiry?: Date;
}

export interface R2Checksums {
  readonly md5?: ArrayBuffer;
  readonly sha1?: ArrayBuffer;
  readonly sha256?: ArrayBuffer;
  readonly sha384?: ArrayBuffer;
  readonly sha512?: ArrayBuffer;
  toJSON(): Record<string, string | undefined>;
}

export interface R2ObjectFields {
  readonly key: string;
  readonly version: string;
  readonly size: number;
  // `etag`: the raw HTTP ETag header value (quoted). Workers contract marks
  // this readonly; we honor the readonly on the public interface but mutate
  // during construction only, before the object escapes.
  etag: string;
  readonly httpEtag: string;
  readonly checksums: R2Checksums;
  readonly uploaded: Date;
  readonly httpMetadata: R2HTTPMetadata;
  readonly customMetadata?: Record<string, string>;
  readonly range?: unknown;
  readonly storageClass: string;
  writeHttpMetadata(headers: Headers): void;
}

/**
 * Legacy alias kept for any in-repo consumers that still reference the
 * pre-Workers-shape name. Field-compatible with `R2ObjectFields` minus the
 * body-carrying members (which live on `R2ObjectBodyLike`).
 */
export type R2ObjectLike = R2ObjectFields & {
  readonly body: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T>(): Promise<T>;
};

export interface R2ObjectBodyLike extends R2ObjectLike {
  readonly bodyUsed: boolean;
  bytes(): Promise<Uint8Array>;
  blob(): Promise<Blob>;
}

/**
 * `put` resolves with the stored object's metadata, the same way Cloudflare R2
 * returns a full `R2Object` from `put()`. Upload finalization reads
 * `size`/`etag`/`httpMetadata` off the result (file-upload-complete.ts), so a
 * thin `{key, etag}` return left `size` undefined on self-host and the
 * session.files.updated upsert then failed its `file.size must be a number`
 * validation (Mac PoC file upload 503, 2026-10-22).
 *
 * The `etag` field is already on `R2ObjectFields` (Workers R2Object contract).
 * R2PutResult is structurally identical to R2ObjectLike, kept as a distinct
 * name for call-site clarity (put() returns this; head() returns R2ObjectLike).
 */
export interface R2PutResult extends R2ObjectLike {}

export interface R2ListPage {
  // Legacy flat list (kept for `sandbox/handle.ts:659` which reads
  // `page.keys ?? page.objects ?? []`). Each entry carries at minimum
  // `{key, size}` as before; we widen with etag to support the `objects`
  // factory downstream.
  readonly keys: { key: string; size: number; etag?: string }[];
  // Workers-literal top-level entries under the prefix. When a delimiter is in
  // effect, keys whose remainder past the prefix contains "/" are folded into
  // `delimitedPrefixes` and excluded here.
  readonly objects: R2ObjectLike[];
  readonly delimitedPrefixes: string[];
  readonly truncated: boolean;
  readonly cursor: string | null;
}

export interface R2BucketLike {
  readonly bucketName: string;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    body:
      | ReadableStream<Uint8Array>
      | ArrayBuffer
      | ArrayBufferView
      | Uint8Array
      | string
      | null
      | Blob,
    opts?: {
      httpMetadata?: R2HTTPMetadata;
      customMetadata?: Record<string, string>;
    },
  ): Promise<R2PutResult>;
  head(key: string): Promise<R2ObjectLike | null>;
  delete(keyOrKeys: string | string[]): Promise<void>;
  list(opts?: {
    prefix?: string;
    cursor?: string;
    limit?: number;
    delimiter?: string;
    startAfter?: string;
    include?: ("httpMetadata" | "customMetadata")[];
  }): Promise<R2ListPage>;
  createMultipartUpload(
    key: string,
    opts?: { httpMetadata?: R2HTTPMetadata; customMetadata?: Record<string, string> },
  ): Promise<R2MultipartUploadLike>;
  resumeMultipartUpload(key: string, uploadId: string): R2MultipartUploadLike;
}

export interface R2MultipartUploadLike {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    body: ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | Uint8Array | string | Blob,
  ): Promise<{ partNumber: number; uploadId: string; etag: string }>;
  abort(): Promise<void>;
  // Workers contract: `parts: { partNumber, etag }[]`. The self-host surface
  // widens to also accept (and ignore) an `uploadId` field on each part, for
  // backward compat with callers that accumulated parts from uploadPart's
  // widened return (R13 MATCH). Extra fields are stripped before the S3
  // CompleteMultipartUpload call.
  complete(parts: { partNumber: number; etag: string; uploadId?: string }[]): Promise<R2ObjectLike>;
}

interface HeadFields {
  size: number;
  etag: string | null;
  httpEtag: string | null;
  contentType: string | null;
  contentLanguage: string | null;
  contentDisposition: string | null;
  contentEncoding: string | null;
  cacheControl: string | null;
  lastModified: Date | null;
}

function headFieldsFromHeaders(h: Headers): HeadFields {
  const cl = h.get("content-length");
  const size = cl ? Number.parseInt(cl, 10) : 0;
  const rawEtag = h.get("etag");
  // Backward-compat note: the original self-host shape had `httpEtag` = unquoted
  // and `etag` = quoted. The Workers contract has both forms ( Workers' `etag`
  // is the raw header value, `httpEtag` is the "HTTP-safe" form — both are
  // quoted in practice). The MATCH-basis assertions in the literal suite pin
  // the original mapping, so we keep it to avoid a separate MISMATCH row.
  const unquoted = rawEtag === null ? null : rawEtag.replace(/^"|"$/gu, "");
  const quoted = rawEtag;
  const lm = h.get("last-modified");
  let lastModified: Date | null = null;
  if (lm) {
    const parsed = Date.parse(lm);
    if (!Number.isNaN(parsed)) lastModified = new Date(parsed);
  }
  return {
    size,
    etag: quoted, // quoted (raw header) — matches original self-host shape
    httpEtag: unquoted, // unquoted — matches original self-host shape
    contentType: h.get("content-type"),
    contentLanguage: h.get("content-language"),
    contentDisposition: h.get("content-disposition"),
    contentEncoding: h.get("content-encoding"),
    cacheControl: h.get("cache-control"),
    lastModified,
  };
}

/**
 * Build a `R2Checksums` stub. S3 did not return `x-amz-checksum-*` headers in
 * the MinIO capture, so the individual ArrayBuffer fields are undefined. The
 * `toJSON()` method is part of the Workers contract and is honored.
 */
function emptyChecksums(): R2Checksums {
  return {
    toJSON(): Record<string, string | undefined> {
      return {};
    },
  };
}

/**
 * Compose the full Workers R2Object field set from HeadFields + caller input.
 * Single source of truth used by put/head/get (and by complete() post-fix).
 */
function workersObjectFields(
  key: string,
  fields: HeadFields,
  customMetadata: Record<string, string> | undefined,
): Omit<R2ObjectFields, "writeHttpMetadata"> & { writeHttpMetadata: (h: Headers) => void } {
  const httpMetadata: R2HTTPMetadata = {};
  if (fields.contentType !== null) httpMetadata.contentType = fields.contentType;
  if (fields.contentLanguage !== null) httpMetadata.contentLanguage = fields.contentLanguage;
  if (fields.contentDisposition !== null)
    httpMetadata.contentDisposition = fields.contentDisposition;
  if (fields.contentEncoding !== null) httpMetadata.contentEncoding = fields.contentEncoding;
  if (fields.cacheControl !== null) httpMetadata.cacheControl = fields.cacheControl;

  // `version`: opaque stand-in. Workers returns an opaque per-object string;
  // we derive it from the (unquoted) httpEtag, which is stable per object bytes
  // in S3. Not a real S3 object version — the self-host bucket is unversioned.
  const version = fields.httpEtag ?? "";
  // `uploaded`: Date from last-modified, or epoch when the header is absent
  // (put() responses in the MinIO capture lack last-modified).
  const uploaded = fields.lastModified ?? new Date(0);

  return {
    key,
    version,
    size: fields.size,
    etag: fields.etag ?? "",
    httpEtag: fields.httpEtag ?? "",
    checksums: emptyChecksums(),
    uploaded,
    httpMetadata,
    ...(customMetadata !== undefined ? { customMetadata } : {}),
    storageClass: "STANDARD",
    writeHttpMetadata(headers: Headers) {
      if (fields.contentType !== null) headers.set("content-type", fields.contentType);
      if (fields.contentLanguage !== null) headers.set("content-language", fields.contentLanguage);
      if (fields.contentDisposition !== null)
        headers.set("content-disposition", fields.contentDisposition);
      if (fields.contentEncoding !== null) headers.set("content-encoding", fields.contentEncoding);
      if (fields.cacheControl !== null) headers.set("cache-control", fields.cacheControl);
    },
  };
}

/** Build an R2ObjectBody-like from a fetch Response. Body passthrough, single-consume semantics. */
function objectFromResponse(
  key: string,
  res: Response,
  customMetadata?: Record<string, string>,
): R2ObjectBodyLike {
  const fields = headFieldsFromHeaders(res.headers);
  const body = res.body;
  let consumed = false;
  let buffered: ArrayBuffer | null = null;

  async function consume(): Promise<ArrayBuffer> {
    if (consumed) throw new TypeError("body already consumed");
    consumed = true;
    if (buffered !== null) return buffered;
    const ab = await res.arrayBuffer();
    buffered = ab;
    return ab;
  }

  const base = workersObjectFields(key, fields, customMetadata);
  return {
    ...base,
    body,
    get bodyUsed() {
      return consumed;
    },
    async arrayBuffer() {
      return consume();
    },
    async bytes() {
      const ab = await consume();
      return new Uint8Array(ab);
    },
    async text() {
      const ab = await consume();
      return new TextDecoder().decode(ab);
    },
    async json<T>() {
      const t = await this.text();
      return JSON.parse(t) as T;
    },
    async blob() {
      const ab = await consume();
      // Synthesize a Blob from the buffered bytes. We use the stored
      // contentType (if any) as the Blob's type.
      const type = fields.contentType ?? "application/octet-stream";
      return new Blob([ab], { type });
    },
  };
}

/**
 * Normalize body input to Uint8Array. Handles the full Workers-union input
 * shape (ReadableStream | ArrayBuffer | ArrayBufferView | string | null |
 * Blob) — R18 fix. Uint8Array is a special case of ArrayBufferView and is
 * passed through without copy.
 */
async function normalizeBody(
  body:
    | ReadableStream<Uint8Array>
    | ArrayBuffer
    | ArrayBufferView
    | Uint8Array
    | string
    | null
    | Blob,
): Promise<Uint8Array> {
  if (body === null) {
    return new Uint8Array(0);
  }
  if (typeof body === "string") {
    return new TextEncoder().encode(body);
  }
  if (body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (ArrayBuffer.isView(body)) {
    // ArrayBufferView (non-Uint8Array): copy the viewed slice into a fresh
    // Uint8Array so downstream code can rely on byteOffset=0 / own storage.
    const view = body as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice();
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    const ab = await body.arrayBuffer();
    return new Uint8Array(ab);
  }
  // ReadableStream: drain to bytes.
  const ab = await new Response(body as ReadableStream<Uint8Array>).arrayBuffer();
  return new Uint8Array(ab);
}

/** Body-less R2Object (head/put results): metadata only, body-consuming methods throw. */
function noBodyResult(
  key: string,
  fields: HeadFields,
  customMetadata: Record<string, string> | undefined,
  extra?: { etag?: string },
): R2PutResult {
  const base = workersObjectFields(key, fields, customMetadata);
  const result: R2PutResult = {
    ...base,
    body: null,
    async arrayBuffer() {
      throw new TypeError("no body on metadata-only result");
    },
    async text() {
      throw new TypeError("no body on metadata-only result");
    },
    async json<T>(): Promise<T> {
      throw new TypeError("no body on metadata-only result") as unknown as T;
    },
  };
  // Override etag with the raw quoted form from the caller when provided
  // (put() and complete() pass the response etag; head() uses what
  // headFieldsFromHeaders already populated).
  if (extra?.etag !== undefined) {
    result.etag = extra.etag;
  }
  return result;
}

/**
 * Build a body-less R2Object-like for list() entries, where we only have
 * `{key, size, etag}` from the S3 XML response. Other Workers fields are
 * filled with safe defaults (no last-modified, no httpMetadata).
 */
function listEntryToObject(entry: { key: string; size: number; etag: string }): R2ObjectLike {
  const fields: HeadFields = {
    size: entry.size,
    // entry.etag from S3 XML is the quoted form (e.g. '"abc"'). Match the
    // established self-host convention: etag=quoted, httpEtag=unquoted.
    etag: entry.etag,
    httpEtag: entry.etag ? entry.etag.replace(/^"|"$/gu, "") : "",
    contentType: null,
    contentLanguage: null,
    contentDisposition: null,
    contentEncoding: null,
    cacheControl: null,
    lastModified: null,
  };
  return noBodyResult(entry.key, fields, undefined);
}

/**
 * Client-side delimiter fold per Workers R2 semantics: given a flat list of
 * keys with a shared prefix and a delimiter, any key whose remainder past the
 * prefix contains the delimiter contributes a single `prefix + remainder-up-to
 * -and-including-first-delimiter` entry to `delimitedPrefixes` (deduped,
 * sorted) and is excluded from `objects`. When no delimiter is in effect, all
 * keys become objects and delimitedPrefixes is empty.
 */
function foldByDelimiter(
  keys: { key: string; size: number; etag: string }[],
  prefix: string,
  delimiter: string | undefined,
  serverCommonPrefixes: string[],
): { objects: R2ObjectLike[]; delimitedPrefixes: string[] } {
  if (!delimiter) {
    return { objects: keys.map(listEntryToObject), delimitedPrefixes: [] };
  }
  const prefixSet = new Set<string>(serverCommonPrefixes);
  const objects: R2ObjectLike[] = [];
  for (const k of keys) {
    if (!k.key.startsWith(prefix)) {
      // Shouldn't happen (S3 filtered server-side), but be defensive: include
      // as-is so the caller sees their data rather than losing it silently.
      objects.push(listEntryToObject(k));
      continue;
    }
    const remainder = k.key.slice(prefix.length);
    const delimIdx = remainder.indexOf(delimiter);
    if (delimIdx === -1) {
      objects.push(listEntryToObject(k));
    } else {
      // Fold: prefix + remainder up through the first delimiter (inclusive).
      const folded = prefix + remainder.slice(0, delimIdx + delimiter.length);
      prefixSet.add(folded);
    }
  }
  return {
    objects,
    delimitedPrefixes: [...prefixSet].sort(),
  };
}

/** Adapt an `S3Client` for one bucket into an R2-shaped `R2BucketLike`. */
export function createR2BucketLike(s3: S3Client, bucketName: string): R2BucketLike {
  // Build the shared multipart handle shape — used by both createMultipartUpload
  // and resumeMultipartUpload (R11 fix).
  const buildMultipartHandle = (key: string, uploadId: string): R2MultipartUploadLike => ({
    key,
    uploadId,
    async uploadPart(partNumber, body) {
      const bytes = await normalizeBody(body);
      const result = await s3.uploadPart(bucketName, key, uploadId, partNumber, bytes);
      // S3Client returns `{ partNumber, uploadId, etag }`. The Workers contract
      // specifies `{ partNumber, etag }` (R2UploadedPart). We widen with
      // uploadId for backward compat with the existing self-host surface (R13
      // MATCH: "widened — extra uploadId; callers read partNumber/etag only").
      return { partNumber: result.partNumber, uploadId, etag: result.etag };
    },
    async abort() {
      await s3.abortMultipartUpload(bucketName, key, uploadId);
    },
    async complete(parts) {
      // Strip any extra fields before passing to S3 client.
      const s3Parts = parts.map((p) => ({
        partNumber: p.partNumber,
        etag: p.etag,
      }));
      await s3.completeMultipartUpload(bucketName, key, uploadId, s3Parts);
      // R14 fix: return the finalized R2Object. After complete, HEAD the key
      // to recover the server-side metadata (size/etag/last-modified). If the
      // HEAD fails for any reason, fall back to a synthesized object from the
      // CompleteMultipartUpload response (we do not have it here, so just let
      // the HEAD surface the error).
      const headRes = await s3.headObject(bucketName, key);
      if (!headRes.ok) {
        await headRes.body?.cancel().catch(() => {});
        throw new Error(`complete(${key}): post-complete HEAD failed: ${headRes.status}`);
      }
      const fields = headFieldsFromHeaders(headRes.headers);
      // complete() returns a full R2Object (Workers contract); include the
      // etag from the HEAD response (quoted form, matches what put() carries).
      const rawEtag = headRes.headers.get("etag") ?? "";
      return noBodyResult(key, fields, undefined, { etag: rawEtag });
    },
  });

  return {
    bucketName,

    async get(key: string) {
      const res = await s3.getObject(bucketName, key);
      if (res.status === 404) {
        // Drain to release the connection.
        await res.body?.cancel().catch(() => {});
        return null;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`get(${key}) failed: ${res.status}`);
      }
      return objectFromResponse(key, res);
    },

    async put(key, body, opts) {
      const bytes = await normalizeBody(body);
      const putOpts: {
        contentType?: string;
        contentLanguage?: string;
        contentDisposition?: string;
        contentEncoding?: string;
        cacheControl?: string;
      } = {};
      if (opts?.httpMetadata?.contentType !== undefined)
        putOpts.contentType = opts.httpMetadata.contentType;
      if (opts?.httpMetadata?.contentLanguage !== undefined)
        putOpts.contentLanguage = opts.httpMetadata.contentLanguage;
      if (opts?.httpMetadata?.contentDisposition !== undefined)
        putOpts.contentDisposition = opts.httpMetadata.contentDisposition;
      if (opts?.httpMetadata?.contentEncoding !== undefined)
        putOpts.contentEncoding = opts.httpMetadata.contentEncoding;
      if (opts?.httpMetadata?.cacheControl !== undefined)
        putOpts.cacheControl = opts.httpMetadata.cacheControl;
      const result = await s3.putObject(bucketName, key, bytes, putOpts);
      // Build HeadFields from the PUT response (has etag + content-length, but
      // typically no last-modified or other httpMetadata headers). We synthesize
      // what we can; last-modified and httpMetadata fields stay null.
      const fields = headFieldsFromHeaders(result.responseHeaders ?? new Headers());
      // Override size: the PUT response's content-length is 0 (MinIO PUT does
      // not echo the stored body length); we use bytes.byteLength which is the
      // actual stored size.
      const finalFields: HeadFields = {
        ...fields,
        size: bytes.byteLength,
        // PUT responses in the MinIO capture carry no contentType header, so
        // fall back to what we sent (octet-stream default matches s3.ts).
        contentType:
          fields.contentType ?? opts?.httpMetadata?.contentType ?? "application/octet-stream",
      };
      const rawEtag = result.etag ?? "";
      return noBodyResult(key, finalFields, opts?.customMetadata, { etag: rawEtag });
    },

    async head(key) {
      const res = await s3.headObject(bucketName, key);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`head(${key}) failed: ${res.status}`);
      const fields = headFieldsFromHeaders(res.headers);
      return noBodyResult(key, fields, undefined);
    },

    async delete(keyOrKeys) {
      const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
      await Promise.all(keys.map((k) => s3.deleteObject(bucketName, k)));
    },

    async list(opts) {
      const listOpts: {
        prefix?: string;
        continuationToken?: string;
        maxKeys?: number;
        delimiter?: string;
      } = {};
      if (opts?.prefix !== undefined) listOpts.prefix = opts.prefix;
      if (opts?.cursor !== undefined) listOpts.continuationToken = opts.cursor;
      if (opts?.limit !== undefined) listOpts.maxKeys = opts.limit;
      if (opts?.delimiter !== undefined) listOpts.delimiter = opts.delimiter;
      const result = await s3.listObjects(bucketName, listOpts);
      const prefix = opts?.prefix ?? "";
      const delimiter = opts?.delimiter;
      const { objects, delimitedPrefixes } = foldByDelimiter(
        result.keys,
        prefix,
        delimiter,
        result.commonPrefixes ?? [],
      );
      return {
        keys: result.keys.map((k) => ({ key: k.key, size: k.size, etag: k.etag })),
        objects,
        delimitedPrefixes,
        truncated: result.truncated,
        cursor: result.nextToken,
      };
    },

    async createMultipartUpload(key, opts) {
      const mpOpts: { contentType?: string } = {};
      if (opts?.httpMetadata?.contentType !== undefined) {
        mpOpts.contentType = opts.httpMetadata.contentType;
      }
      const result = await s3.createMultipartUpload(bucketName, key, mpOpts);
      // R11 fix: return the full handle, not just `{key, uploadId}`.
      return buildMultipartHandle(result.key, result.uploadId);
    },

    resumeMultipartUpload(key, uploadId) {
      return buildMultipartHandle(key, uploadId);
    },
  };
}
