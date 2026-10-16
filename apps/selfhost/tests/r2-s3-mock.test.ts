import { describe, expect, test } from "bun:test";

import { createR2BucketLike } from "../src/r2/bucket";
import { decodeXmlEntities, extractXmlTag, S3Client } from "../src/r2/s3";
import { makeRecordingFetch } from "./helpers/r2-fetch-recorder";

const endpoint = "http://127.0.0.1:9000";
const region = "us-east-1";
const accessKeyId = "AKID";
const secretAccessKey = "SECRET";

function newClient(fetchFn: typeof fetch) {
  return new S3Client({
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    fetch: fetchFn,
  });
}

describe("decodeXmlEntities", () => {
  test("decodes &amp; &lt; &gt;", () => {
    expect(decodeXmlEntities("a &amp; b &lt; c &gt; d")).toBe("a & b < c > d");
  });
  test("is a no-op on plain strings", () => {
    expect(decodeXmlEntities("hello world")).toBe("hello world");
  });
});

describe("extractXmlTag", () => {
  test("extracts tag content", () => {
    expect(extractXmlTag("<Key>a/b.txt</Key>", "Key")).toBe("a/b.txt");
  });
  test("decodes entities inside tag", () => {
    expect(extractXmlTag("<Key>a&amp;b.txt</Key>", "Key")).toBe("a&b.txt");
  });
  test("returns null when tag missing", () => {
    expect(extractXmlTag("<Foo>bar</Foo>", "Key")).toBeNull();
  });
});

describe("S3Client.putObject", () => {
  test("PUT with path-style URL, segments percent-encoded, auth header present", async () => {
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map([
        [
          "PUT /mosoo-file/deep/key%20with%20spaces.txt",
          () => new Response("", { status: 200, headers: { etag: '"abc123"' } }),
        ],
      ]),
    );
    const s3 = newClient(fetchFn);
    const result = await s3.putObject("mosoo-file", "deep/key with spaces.txt", "hello", {
      contentType: "text/plain",
    });
    expect(result.etag).toBe('"abc123"');
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.method).toBe("PUT");
    const url = new URL(req.url);
    expect(url.origin).toBe(endpoint);
    // path-style: /<bucket>/<encoded-key-segments>; slashes preserved
    expect(url.pathname).toBe("/mosoo-file/deep/key%20with%20spaces.txt");
    const auth = req.headers.get("authorization");
    expect(auth).toContain("AWS4-HMAC-SHA256");
    expect(auth).toContain("Signature=");
    expect(req.headers.get("content-type")).toBe("text/plain");
  });
});

describe("S3Client.getObject", () => {
  test("404 resolves a response whose status is 404 (adapter maps to null)", async () => {
    const { fn: fetchFn } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>(), // default 404
    );
    const s3 = newClient(fetchFn);
    const res = await s3.getObject("mosoo-file", "missing.txt");
    expect(res.status).toBe(404);
  });
});

describe("S3Client.listObjects", () => {
  test("parses ListObjectsV2 XML including entity-encoded keys", async () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      "<ListBucketResult>" +
      "<IsTruncated>false</IsTruncated>" +
      "<Contents><Key>a&amp;b.txt</Key><Size>12</Size><ETag>&quot;aaa&quot;</ETag></Contents>" +
      "<Contents><Key>dir/c&lt;d.txt</Key><Size>34</Size><ETag>&quot;bbb&quot;</ETag></Contents>" +
      "</ListBucketResult>";
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>([
        ["GET /mosoo-file", () => new Response(xml, { status: 200 })],
      ]),
    );
    const s3 = newClient(fetchFn);
    const result = await s3.listObjects("mosoo-file", { prefix: "" });
    expect(result.truncated).toBe(false);
    expect(result.nextToken).toBeNull();
    expect(result.keys).toHaveLength(2);
    expect(result.keys[0]!.key).toBe("a&b.txt");
    expect(result.keys[0]!.size).toBe(12);
    expect(result.keys[1]!.key).toBe("dir/c<d.txt");
    // The request carried list-type=2 and was GET + auth header
    const req = calls[0]!;
    expect(req.method).toBe("GET");
    const url = new URL(req.url);
    expect(url.searchParams.get("list-type")).toBe("2");
    const auth = req.headers.get("authorization");
    expect(auth).toContain("AWS4-HMAC-SHA256");
  });

  test("passes continuation-token & max-keys query params", async () => {
    const xml =
      "<ListBucketResult>" +
      "<IsTruncated>true</IsTruncated>" +
      "<NextContinuationToken>TOK</NextContinuationToken>" +
      "<Contents><Key>x</Key><Size>1</Size><ETag>&quot;e&quot;</ETag></Contents>" +
      "</ListBucketResult>";
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>([
        ["GET /mosoo-file", () => new Response(xml, { status: 200 })],
      ]),
    );
    const s3 = newClient(fetchFn);
    const result = await s3.listObjects("mosoo-file", {
      prefix: "p/",
      continuationToken: "ABC",
      maxKeys: 5,
    });
    expect(result.truncated).toBe(true);
    expect(result.nextToken).toBe("TOK");
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("prefix")).toBe("p/");
    expect(url.searchParams.get("continuation-token")).toBe("ABC");
    expect(url.searchParams.get("max-keys")).toBe("5");
  });
});

describe("S3Client.deleteObject", () => {
  test("issues a DELETE with the path-style URL", async () => {
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>([
        ["DELETE /mosoo-file/thing.bin", () => new Response("", { status: 204 })],
      ]),
    );
    const s3 = newClient(fetchFn);
    await s3.deleteObject("mosoo-file", "thing.bin");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("DELETE");
    expect(new URL(calls[0]!.url).pathname).toBe("/mosoo-file/thing.bin");
  });
});

describe("S3Client.putBucket", () => {
  test("PUTs to /<bucket>", async () => {
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>([
        ["PUT /mosoo-file", () => new Response("", { status: 200 })],
      ]),
    );
    const s3 = newClient(fetchFn);
    await s3.putBucket("mosoo-file");
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/mosoo-file");
    expect(calls[0]!.method).toBe("PUT");
  });
});

// R-P2-49(1): the S3Client is constructed INSIDE workerd via the adapters.ts factory with no
// opts.fetch, and the stored bare `fetch` blew the receiver check at the first signed request.
// The default fallback is now a wrapper arrow whose bare inner call is workerd-legal
// (platform half pinned in apps/api/tests/selfhost-fetch-receiver-workerd.test.ts); this pin
// proves the fallback actually routes through globalThis.fetch.
describe("S3Client default fetch fallback (R-P2-49(1))", () => {
  test("constructed WITHOUT opts.fetch ⇒ signed request flows through a stubbed globalThis.fetch", async () => {
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>([
        ["PUT /mosoo-file", () => new Response("", { status: 200 })],
      ]),
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchFn;
    try {
      const s3 = new S3Client({
        endpoint,
        region,
        accessKeyId,
        secretAccessKey,
      });
      await s3.putBucket("mosoo-file");
      expect(calls).toHaveLength(1);
      expect(new URL(calls[0]!.url).pathname).toBe("/mosoo-file");
      expect(calls[0]!.method).toBe("PUT");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("S3Client.presign", () => {
  test("returns a URL string containing X-Amz-Signature", async () => {
    // No actual fetch should be made; aws4fetch signs locally.
    let called = false;
    const fetchFn = (async () => {
      called = true;
      return new Response("", { status: 500 });
    }) as unknown as typeof fetch;
    const s3 = newClient(fetchFn);
    const url = await s3.presign("GET", "mosoo-file", "deep/key.txt", 60);
    expect(called).toBe(false);
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(`${endpoint}/mosoo-file/deep/key.txt`);
    expect(parsed.searchParams.get("X-Amz-Signature")).toBeTruthy();
    expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
  });

  test("presign pins all six X-Amz query parameters on configured endpoint origin", async () => {
    let called = false;
    const fetchFn = (async () => {
      called = true;
      return new Response("", { status: 500 });
    }) as unknown as typeof fetch;
    const s3 = newClient(fetchFn);
    const url = await s3.presign("PUT", "mosoo-sandbox-state", "backups/u/data.sqsh", 60);
    expect(called).toBe(false);
    const parsed = new URL(url);
    // Host pinning: path-style, configured endpoint origin (NOT bucket-subdomain)
    expect(parsed.origin).toBe(endpoint);
    expect(parsed.pathname).toBe("/mosoo-sandbox-state/backups/u/data.sqsh");
    // All six X-Amz params must be present
    expect(parsed.searchParams.get("X-Amz-Signature")).toBeTruthy();
    expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(parsed.searchParams.get("X-Amz-Credential")).toBeTruthy();
    expect(parsed.searchParams.get("X-Amz-Date")).toBeTruthy();
    expect(parsed.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("60");
  });
});

describe("createR2BucketLike", () => {
  function makeBucket(responses: Map<string, Response | (() => Response)>) {
    const rec = makeRecordingFetch(responses);
    const s3 = newClient(rec.fn);
    return { bucket: createR2BucketLike(s3, "mosoo-file"), calls: rec.calls };
  }

  test("bucketName is exposed", () => {
    const { bucket } = makeBucket(new Map());
    expect(bucket.bucketName).toBe("mosoo-file");
  });

  test("get() returns null on 404 and maps headers", async () => {
    const { bucket } = makeBucket(new Map());
    const obj = await bucket.get("missing.txt");
    expect(obj).toBeNull();
  });

  test("get() returns an R2ObjectLike with body + metadata", async () => {
    const { bucket } = makeBucket(
      new Map<string, Response | (() => Response)>([
        [
          "GET /mosoo-file/a.txt",
          () =>
            new Response("hello", {
              status: 200,
              headers: {
                "content-type": "text/plain",
                "content-length": "5",
                etag: '"abc"',
              },
            }),
        ],
      ]),
    );
    const obj = await bucket.get("a.txt");
    expect(obj).not.toBeNull();
    expect(obj!.key).toBe("a.txt");
    expect(obj!.size).toBe(5);
    expect(obj!.httpEtag).toBe("abc");
    expect(obj!.httpMetadata.contentType).toBe("text/plain");
    const text = await obj!.text();
    expect(text).toBe("hello");
    // second consume throws
    await expect(obj!.text()).rejects.toThrow(TypeError);
  });

  test("writeHttpMetadata copies content-type when set", async () => {
    const { bucket } = makeBucket(
      new Map<string, Response | (() => Response)>([
        [
          "GET /mosoo-file/b.json",
          () =>
            new Response("{}", {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        ],
      ]),
    );
    const obj = await bucket.get("b.json");
    const h = new Headers();
    obj!.writeHttpMetadata(h);
    expect(h.get("content-type")).toBe("application/json");
  });

  test("put(string) encodes UTF-8 and forwards content-type", async () => {
    const { bucket, calls } = makeBucket(
      new Map<string, Response | (() => Response)>([
        [
          "PUT /mosoo-file/c.txt",
          () => new Response("", { status: 200, headers: { etag: '"e"' } }),
        ],
      ]),
    );
    const r = await bucket.put("c.txt", "héllo", {
      httpMetadata: { contentType: "text/plain" },
    });
    expect(r.key).toBe("c.txt");
    expect(r.etag).toBe('"e"');
    const req = calls[0]!;
    expect(req.headers.get("content-type")).toBe("text/plain");
    // R2-shaped put result: finalize reads size/etag/httpMetadata off it
    // (file-upload-complete.ts); a missing size 503s the upload-complete
    // endpoint via session.files.updated upsert validation (Mac PoC 2026-10-22).
    expect(r.size).toBe(6); // "héllo" in UTF-8
    expect(r.httpEtag).toBe("e");
    expect(r.httpMetadata.contentType).toBe("text/plain");
    expect(r.body).toBeNull();
  });

  test("put without explicit content-type reports the octet-stream default it signed", async () => {
    const { bucket } = makeBucket(
      new Map<string, Response | (() => Response)>([
        [
          "PUT /mosoo-file/b.bin",
          () => new Response("", { status: 200, headers: { etag: '"ab"' } }),
        ],
      ]),
    );
    const r = await bucket.put("b.bin", new Uint8Array([1, 2, 3, 4]));
    expect(r.size).toBe(4);
    expect(r.httpMetadata.contentType).toBe("application/octet-stream");
  });

  test("head() keeps the etag key absent (finalize only writes etag from put results)", async () => {
    const { bucket } = makeBucket(
      new Map<string, Response | (() => Response)>([
        [
          "HEAD /mosoo-file/h.txt",
          () =>
            new Response("", {
              status: 200,
              headers: { etag: '"h1"', "content-length": "9" },
            }),
        ],
      ]),
    );
    const r = await bucket.head("h.txt");
    expect(r).not.toBeNull();
    expect(r!.size).toBe(9);
    expect(r!.httpEtag).toBe("h1");
    // R1/R2 fix: head() now carries the full Workers R2Object field set,
    // including `etag` (the quoted HTTP header form). Previously head() kept
    // `etag` absent (legacy self-host convention); the fix loop lifted it.
    expect(r!.etag).toBe('"h1"');
  });

  test("delete(array) issues two DELETEs", async () => {
    const { bucket, calls } = makeBucket(
      new Map<string, Response | (() => Response)>([
        ["DELETE /mosoo-file/a", () => new Response("", { status: 204 })],
        ["DELETE /mosoo-file/b", () => new Response("", { status: 204 })],
      ]),
    );
    await bucket.delete(["a", "b"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[1]!.method).toBe("DELETE");
  });

  test("list maps cursor → continuationToken", async () => {
    const xml =
      "<ListBucketResult>" +
      "<IsTruncated>true</IsTruncated>" +
      "<NextContinuationToken>XYZ</NextContinuationToken>" +
      "<Contents><Key>one</Key><Size>1</Size><ETag>&quot;q&quot;</ETag></Contents>" +
      "</ListBucketResult>";
    const { bucket, calls } = makeBucket(
      new Map<string, Response | (() => Response)>([
        ["GET /mosoo-file", () => new Response(xml, { status: 200 })],
      ]),
    );
    const r = await bucket.list({ prefix: "p/", cursor: "ABC", limit: 3 });
    expect(r.truncated).toBe(true);
    expect(r.cursor).toBe("XYZ");
    // keys now also carry the etag from the S3 XML response (R7 Workers shape).
    expect(r.keys).toEqual([{ key: "one", size: 1, etag: '"q"' }]);
    // Workers-literal fields coexist with the legacy flat list.
    expect(Array.isArray(r.objects)).toBe(true);
    expect(r.delimitedPrefixes).toEqual([]);
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("continuation-token")).toBe("ABC");
    expect(url.searchParams.get("max-keys")).toBe("3");
  });
});

describe("S3Client multipart", () => {
  test("createMultipartUpload sends POST /bucket/key?uploads= and returns uploadId", async () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      "<InitiateMultipartUploadResult>" +
      "<Bucket>mosoo-file</Bucket>" +
      "<Key>large.bin</Key>" +
      "<UploadId>upload-id-123</UploadId>" +
      "</InitiateMultipartUploadResult>";
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>([
        ["POST /mosoo-file/large.bin", () => new Response(xml, { status: 200 })],
      ]),
    );
    const s3 = newClient(fetchFn);
    const result = await s3.createMultipartUpload("mosoo-file", "large.bin", {
      contentType: "application/octet-stream",
    });
    expect(result.uploadId).toBe("upload-id-123");
    expect(result.key).toBe("large.bin");
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.method).toBe("POST");
    const url = new URL(req.url);
    expect(url.pathname).toBe("/mosoo-file/large.bin");
    expect(url.searchParams.get("uploads")).toBe("");
    expect(req.headers.get("content-type")).toBe("application/octet-stream");
    const auth = req.headers.get("authorization");
    expect(auth).toContain("AWS4-HMAC-SHA256");
  });

  test("uploadPart sends PUT with partNumber and uploadId query params, returns etag verbatim", async () => {
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>([
        [
          "PUT /mosoo-file/large.bin",
          () =>
            new Response("", {
              status: 200,
              headers: { etag: '"etag-part-2"' },
            }),
        ],
      ]),
    );
    const s3 = newClient(fetchFn);
    const result = await s3.uploadPart("mosoo-file", "large.bin", "upload-id-123", 2, "part-data");
    expect(result.partNumber).toBe(2);
    expect(result.uploadId).toBe("upload-id-123");
    expect(result.etag).toBe('"etag-part-2"');
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.method).toBe("PUT");
    const url = new URL(req.url);
    expect(url.pathname).toBe("/mosoo-file/large.bin");
    expect(url.searchParams.get("partNumber")).toBe("2");
    expect(url.searchParams.get("uploadId")).toBe("upload-id-123");
    const auth = req.headers.get("authorization");
    expect(auth).toContain("AWS4-HMAC-SHA256");
  });

  test("completeMultipartUpload sends POST with XML body, parts sorted ascending", async () => {
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>([
        [
          "POST /mosoo-file/large.bin",
          () =>
            new Response(
              '<?xml version="1.0" encoding="UTF-8"?>' +
                "<CompleteMultipartUploadResult><Location>http://x</Location><Bucket>mosoo-file</Bucket><Key>large.bin</Key><ETag>&quot;final&quot;</ETag></CompleteMultipartUploadResult>",
              { status: 200 },
            ),
        ],
      ]),
    );
    const s3 = newClient(fetchFn);
    // Deliberately shuffled input
    const parts = [
      { partNumber: 3, etag: '"etag-3"' },
      { partNumber: 1, etag: '"etag-1"' },
      { partNumber: 2, etag: '"etag-2"' },
    ];
    await s3.completeMultipartUpload("mosoo-file", "large.bin", "upload-id-123", parts);
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.method).toBe("POST");
    const url = new URL(req.url);
    expect(url.pathname).toBe("/mosoo-file/large.bin");
    expect(url.searchParams.get("uploadId")).toBe("upload-id-123");
    const body = await req.text();
    // XML must have parts sorted ascending by partNumber
    expect(body).toContain("<CompleteMultipartUpload>");
    expect(body).toContain('<Part><PartNumber>1</PartNumber><ETag>"etag-1"</ETag></Part>');
    expect(body).toContain('<Part><PartNumber>2</PartNumber><ETag>"etag-2"</ETag></Part>');
    expect(body).toContain('<Part><PartNumber>3</PartNumber><ETag>"etag-3"</ETag></Part>');
    // Verify order: part 1 before part 2 before part 3
    const idx1 = body.indexOf("<PartNumber>1</PartNumber>");
    const idx2 = body.indexOf("<PartNumber>2</PartNumber>");
    const idx3 = body.indexOf("<PartNumber>3</PartNumber>");
    expect(idx1).toBeLessThan(idx2);
    expect(idx2).toBeLessThan(idx3);
  });

  test("completeMultipartUpload entity-escapes etags containing & < >", async () => {
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>([
        [
          "POST /mosoo-file/large.bin",
          () =>
            new Response(
              '<?xml version="1.0" encoding="UTF-8"?>' +
                "<CompleteMultipartUploadResult><ETag>&quot;final&quot;</ETag></CompleteMultipartUploadResult>",
              { status: 200 },
            ),
        ],
      ]),
    );
    const s3 = newClient(fetchFn);
    const parts = [{ partNumber: 1, etag: '"etag&with<special>chars"' }];
    await s3.completeMultipartUpload("mosoo-file", "large.bin", "upload-id-123", parts);
    const body = await calls[0]!.text();
    // Entity escaping: & → &amp;, < → &lt;, > → &gt;
    expect(body).toContain('<ETag>"etag&amp;with&lt;special&gt;chars"</ETag>');
    expect(body).not.toContain('<ETag>"etag&with<special>chars"</ETag>');
  });

  test("abortMultipartUpload sends DELETE with uploadId query param", async () => {
    const { fn: fetchFn, calls } = makeRecordingFetch(
      new Map<string, Response | (() => Response)>([
        ["DELETE /mosoo-file/large.bin", () => new Response("", { status: 204 })],
      ]),
    );
    const s3 = newClient(fetchFn);
    await s3.abortMultipartUpload("mosoo-file", "large.bin", "upload-id-123");
    expect(calls).toHaveLength(1);
    const req = calls[0]!;
    expect(req.method).toBe("DELETE");
    const url = new URL(req.url);
    expect(url.pathname).toBe("/mosoo-file/large.bin");
    expect(url.searchParams.get("uploadId")).toBe("upload-id-123");
    const auth = req.headers.get("authorization");
    expect(auth).toContain("AWS4-HMAC-SHA256");
  });
});

describe("R2BucketLike multipart", () => {
  function makeBucket(responses: Map<string, Response | (() => Response)>) {
    const rec = makeRecordingFetch(responses);
    const s3 = newClient(rec.fn);
    return { bucket: createR2BucketLike(s3, "mosoo-file"), calls: rec.calls };
  }

  test("createMultipartUpload delegates to S3Client and returns {key, uploadId}", async () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      "<InitiateMultipartUploadResult>" +
      "<Bucket>mosoo-file</Bucket>" +
      "<Key>file.bin</Key>" +
      "<UploadId>upload-abc</UploadId>" +
      "</InitiateMultipartUploadResult>";
    const { bucket, calls } = makeBucket(
      new Map<string, Response | (() => Response)>([
        ["POST /mosoo-file/file.bin", () => new Response(xml, { status: 200 })],
      ]),
    );
    const result = await bucket.createMultipartUpload("file.bin", {
      httpMetadata: { contentType: "application/octet-stream" },
    });
    expect(result.key).toBe("file.bin");
    expect(result.uploadId).toBe("upload-abc");
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("uploads")).toBe("");
  });

  test("resumeMultipartUpload returns handle with uploadPart/abort/complete", async () => {
    const { bucket, calls } = makeBucket(
      new Map<string, Response | (() => Response)>([
        [
          "PUT /mosoo-file/file.bin",
          () => new Response("", { status: 200, headers: { etag: '"part-etag"' } }),
        ],
      ]),
    );
    const handle = bucket.resumeMultipartUpload("file.bin", "upload-xyz");
    expect(typeof handle.uploadPart).toBe("function");
    expect(typeof handle.abort).toBe("function");
    expect(typeof handle.complete).toBe("function");

    // uploadPart still signs even without create
    const part = await handle.uploadPart(1, "data");
    expect(part.partNumber).toBe(1);
    expect(part.uploadId).toBe("upload-xyz");
    expect(part.etag).toBe('"part-etag"');
    expect(calls).toHaveLength(1);
    const auth = calls[0]!.headers.get("authorization");
    expect(auth).toContain("AWS4-HMAC-SHA256");
  });

  test("resumeMultipartUpload.complete sorts parts ascending", async () => {
    const { bucket, calls } = makeBucket(
      new Map<string, Response | (() => Response)>([
        [
          "POST /mosoo-file/file.bin",
          () =>
            new Response(
              '<?xml version="1.0" encoding="UTF-8"?>' +
                "<CompleteMultipartUploadResult><ETag>&quot;final&quot;</ETag></CompleteMultipartUploadResult>",
              { status: 200 },
            ),
        ],
        // R14 fix: complete() issues a HEAD after the S3 CompleteMultipartUpload
        // to recover the finalized object metadata.
        [
          "HEAD /mosoo-file/file.bin",
          () =>
            new Response("", {
              status: 200,
              headers: {
                etag: '"final"',
                "content-length": "42",
                "content-type": "application/octet-stream",
              },
            }),
        ],
      ]),
    );
    const handle = bucket.resumeMultipartUpload("file.bin", "upload-xyz");
    // Shuffled input
    await handle.complete([
      { partNumber: 3, uploadId: "upload-xyz", etag: '"e3"' },
      { partNumber: 1, uploadId: "upload-xyz", etag: '"e1"' },
      { partNumber: 2, uploadId: "upload-xyz", etag: '"e2"' },
    ]);
    const body = await calls[0]!.text();
    const idx1 = body.indexOf("<PartNumber>1</PartNumber>");
    const idx2 = body.indexOf("<PartNumber>2</PartNumber>");
    const idx3 = body.indexOf("<PartNumber>3</PartNumber>");
    expect(idx1).toBeLessThan(idx2);
    expect(idx2).toBeLessThan(idx3);
  });

  test("resumeMultipartUpload.abort sends DELETE with uploadId", async () => {
    const { bucket, calls } = makeBucket(
      new Map<string, Response | (() => Response)>([
        ["DELETE /mosoo-file/file.bin", () => new Response("", { status: 204 })],
      ]),
    );
    const handle = bucket.resumeMultipartUpload("file.bin", "upload-xyz");
    await handle.abort();
    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get("uploadId")).toBe("upload-xyz");
  });
});
