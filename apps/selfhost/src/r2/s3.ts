import { AwsClient } from "aws4fetch";

/** Decode the four XML entities `&amp;`, `&lt;`, `&gt;`, `&quot;` used inside S3 XML payloads. */
export function decodeXmlEntities(input: string): string {
  return input.replace(/&amp;|&lt;|&gt;|&quot;/gu, (m) => {
    if (m === "&amp;") return "&";
    if (m === "&lt;") return "<";
    if (m === "&gt;") return ">";
    if (m === "&quot;") return '"';
    return m;
  });
}

/** Encode the three XML entities `&`, `<`, `>` for use inside S3 XML payloads. */
export function encodeXmlEntities(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Extract the text content of the first occurrence of `<tag>…</tag>`, decoding XML entities. */
export function extractXmlTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u");
  const m = xml.match(re);
  if (!m) return null;
  return decodeXmlEntities(m[1]!);
}

export interface S3ClientOptions {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  fetch?: typeof fetch;
}

export interface ListObjectsResult {
  keys: { key: string; size: number; etag: string }[];
  truncated: boolean;
  nextToken: string | null;
  // Server-side common prefixes (returned inside `<CommonPrefixes><Prefix>…
  // </Prefix></CommonPrefixes>` blocks when the request carries a `delimiter`
  // query parameter). Empty when the request had no delimiter or when none
  // matched.
  commonPrefixes?: string[];
}

/**
 * Minimal S3 client that uses path-style URLs, AWS4-HMAC-SHA256 request signing via aws4fetch,
 * and supports the operations needed for the MinIO-backed R2 adapter.
 */
export class S3Client {
  readonly endpoint: string;
  readonly region: string;
  readonly aws: AwsClient;
  readonly fetchImpl: typeof fetch;

  constructor(opts: S3ClientOptions) {
    this.endpoint = opts.endpoint.replace(/\/+$/u, "");
    this.region = opts.region;
    this.aws = new AwsClient({
      accessKeyId: opts.accessKeyId,
      secretAccessKey: opts.secretAccessKey,
      service: "s3",
      region: opts.region,
    });
    // R-P2-49(1) latent twin of the handle.ts defect: this client is constructed INSIDE workerd
    // via the adapters.ts factory, and a bare `fetch` stored on the instance throws
    // "Illegal invocation" when signedRequest calls it via the field receiver. The wrapper
    // arrow's bare inner call keeps `typeof fetch` typing (the cast restores the global's extra
    // members, e.g. Bun's fetch.preconnect) and is receiver-free (workerd-legal).
    this.fetchImpl = opts.fetch ?? (((input, init) => fetch(input, init)) as typeof fetch);
  }

  /** Path-style URL: `<endpoint>/<bucket>[/<key>]`, percent-encoding each path segment. */
  url(bucket: string, key?: string): string {
    const segments = [bucket];
    if (key !== undefined) {
      for (const seg of key.split("/")) {
        if (seg.length > 0) segments.push(seg);
      }
    }
    const encoded = segments.map((s) => encodeURIComponent(s)).join("/");
    return `${this.endpoint}/${encoded}`;
  }

  private async signedRequest(urlString: string, init: RequestInit = {}): Promise<Response> {
    const req = new Request(urlString, init);
    req.headers.set("host", new URL(urlString).host);
    const signed = await this.aws.sign(req);
    return this.fetchImpl(signed);
  }

  async putBucket(name: string): Promise<void> {
    const res = await this.signedRequest(this.url(name), { method: "PUT" });
    if (!res.ok && res.status !== 409) {
      const text = await res.text().catch(() => "");
      throw new Error(`putBucket(${name}) failed: ${res.status} ${text}`);
    }
  }

  async getObject(bucket: string, key: string): Promise<Response> {
    return this.signedRequest(this.url(bucket, key));
  }

  async putObject(
    bucket: string,
    key: string,
    body: Uint8Array | string,
    opts?: {
      contentType?: string;
      contentLanguage?: string;
      contentDisposition?: string;
      contentEncoding?: string;
      cacheControl?: string;
    },
  ): Promise<{ etag: string | null; responseHeaders: Headers }> {
    const headers: Record<string, string> = {
      // Bun 1.3.9 + aws4fetch silently stores 0 bytes on a signed PUT that
      // carries no Content-Type header (observed on MinIO: 200 OK + empty-MD5
      // etag). Default to octet-stream so callers without explicit metadata —
      // and multipart parts, which structurally cannot carry a content type —
      // always send a Content-Type.
      "content-type": opts?.contentType ?? "application/octet-stream",
    };
    if (opts?.contentLanguage !== undefined) headers["content-language"] = opts.contentLanguage;
    if (opts?.contentDisposition !== undefined)
      headers["content-disposition"] = opts.contentDisposition;
    if (opts?.contentEncoding !== undefined) headers["content-encoding"] = opts.contentEncoding;
    if (opts?.cacheControl !== undefined) headers["cache-control"] = opts.cacheControl;
    const res = await this.signedRequest(this.url(bucket, key), {
      method: "PUT",
      headers,
      body: body as unknown as BodyInit,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`putObject(${bucket}/${key}) failed: ${res.status} ${text}`);
    }
    const etag = res.headers.get("etag");
    return { etag, responseHeaders: res.headers };
  }

  async headObject(bucket: string, key: string): Promise<Response> {
    return this.signedRequest(this.url(bucket, key), { method: "HEAD" });
  }

  async deleteObject(bucket: string, key: string): Promise<void> {
    const res = await this.signedRequest(this.url(bucket, key), { method: "DELETE" });
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => "");
      throw new Error(`deleteObject(${bucket}/${key}) failed: ${res.status} ${text}`);
    }
  }

  async listObjects(
    bucket: string,
    opts: {
      prefix?: string;
      continuationToken?: string;
      maxKeys?: number;
      delimiter?: string;
    } = {},
  ): Promise<ListObjectsResult> {
    const u = new URL(this.url(bucket));
    u.searchParams.set("list-type", "2");
    if (opts.prefix) u.searchParams.set("prefix", opts.prefix);
    if (opts.continuationToken) u.searchParams.set("continuation-token", opts.continuationToken);
    if (opts.maxKeys !== undefined) u.searchParams.set("max-keys", String(opts.maxKeys));
    if (opts.delimiter !== undefined) u.searchParams.set("delimiter", opts.delimiter);
    const res = await this.signedRequest(u.toString());
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`listObjects(${bucket}) failed: ${res.status} ${text}`);
    }
    const xml = await res.text();
    const keys: { key: string; size: number; etag: string }[] = [];
    const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/gu;
    let cm: RegExpExecArray | null;
    while ((cm = contentsRe.exec(xml)) !== null) {
      const block = cm[1]!;
      const k = extractXmlTag(block, "Key");
      if (k === null) continue;
      const sText = extractXmlTag(block, "Size");
      const eText = extractXmlTag(block, "ETag");
      keys.push({
        key: k,
        size: sText ? Number.parseInt(sText, 10) : 0,
        etag: eText ?? "",
      });
    }
    // Parse <CommonPrefixes><Prefix>…</Prefix></CommonPrefixes> blocks.
    const commonPrefixes: string[] = [];
    const cpRe = /<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/gu;
    while ((cm = cpRe.exec(xml)) !== null) {
      const block = cm[1]!;
      const p = extractXmlTag(block, "Prefix");
      if (p !== null) commonPrefixes.push(p);
    }
    const truncated = extractXmlTag(xml, "IsTruncated") === "true";
    const nextToken = extractXmlTag(xml, "NextContinuationToken");
    return { keys, truncated, nextToken, commonPrefixes };
  }

  async presign(
    method: "GET" | "PUT",
    bucket: string,
    key: string,
    expiresSeconds: number,
  ): Promise<string> {
    const base = new URL(this.url(bucket, key));
    base.searchParams.set("X-Amz-Expires", String(expiresSeconds));
    const req = new Request(base.toString(), { method });
    req.headers.set("host", base.host);
    const signed = await this.aws.sign(req, { aws: { signQuery: true } });
    return signed.url;
  }

  /**
   * Initiate a multipart upload. Returns the uploadId needed for subsequent uploadPart calls.
   * POST /bucket/key?uploads=
   */
  async createMultipartUpload(
    bucket: string,
    key: string,
    opts?: { contentType?: string },
  ): Promise<{ key: string; uploadId: string }> {
    const u = new URL(this.url(bucket, key));
    u.searchParams.set("uploads", "");
    const headers: Record<string, string> = {};
    if (opts?.contentType) headers["content-type"] = opts.contentType;
    const res = await this.signedRequest(u.toString(), { method: "POST", headers });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`createMultipartUpload(${bucket}/${key}) failed: ${res.status} ${text}`);
    }
    const xml = await res.text();
    const uploadId = extractXmlTag(xml, "UploadId");
    if (!uploadId) {
      throw new Error(`createMultipartUpload: UploadId not found in response`);
    }
    return { key, uploadId };
  }

  /**
   * Upload a part in a multipart upload. Returns the etag from the response header.
   * PUT /bucket/key?partNumber=N&uploadId=X
   */
  async uploadPart(
    bucket: string,
    key: string,
    uploadId: string,
    partNumber: number,
    body: Uint8Array | string,
  ): Promise<{ partNumber: number; uploadId: string; etag: string }> {
    const u = new URL(this.url(bucket, key));
    u.searchParams.set("partNumber", String(partNumber));
    u.searchParams.set("uploadId", uploadId);
    // Same Content-Type default as putObject — Bun 1.3.9 silently stores 0
    // bytes on a signed PUT without Content-Type (see putObject comment).
    const res = await this.signedRequest(u.toString(), {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: body as unknown as BodyInit,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `uploadPart(${bucket}/${key} part=${partNumber}) failed: ${res.status} ${text}`,
      );
    }
    const etag = res.headers.get("etag");
    if (!etag) {
      throw new Error(`uploadPart: etag header missing from response`);
    }
    return { partNumber, uploadId, etag };
  }

  /**
   * Complete a multipart upload by providing the list of parts.
   * POST /bucket/key?uploadId=X with CompleteMultipartUpload XML body.
   * Parts are sorted ascending by partNumber before building the XML.
   */
  async completeMultipartUpload(
    bucket: string,
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<void> {
    const u = new URL(this.url(bucket, key));
    u.searchParams.set("uploadId", uploadId);
    // Sort parts ascending by partNumber
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    // Build CompleteMultipartUpload XML with entity-escaped etags
    const partXml = sorted
      .map((p) => {
        const escapedEtag = encodeXmlEntities(p.etag);
        return `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapedEtag}</ETag></Part>`;
      })
      .join("");
    const xml = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${partXml}</CompleteMultipartUpload>`;
    const res = await this.signedRequest(u.toString(), {
      method: "POST",
      headers: { "content-type": "application/xml" },
      body: xml,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`completeMultipartUpload(${bucket}/${key}) failed: ${res.status} ${text}`);
    }
  }

  /**
   * Abort a multipart upload. After abort, uploaded parts are deleted.
   * DELETE /bucket/key?uploadId=X
   */
  async abortMultipartUpload(bucket: string, key: string, uploadId: string): Promise<void> {
    const u = new URL(this.url(bucket, key));
    u.searchParams.set("uploadId", uploadId);
    const res = await this.signedRequest(u.toString(), { method: "DELETE" });
    if (!res.ok && res.status !== 404) {
      const text = await res.text().catch(() => "");
      throw new Error(`abortMultipartUpload(${bucket}/${key}) failed: ${res.status} ${text}`);
    }
  }
}
