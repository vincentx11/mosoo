/**
 * Integration test for the S3 client and R2 adapter against a real MinIO / S3-compatible
 * endpoint. Gated on `MOSOO_SELFHOST_S3_ENDPOINT` (plus access key + secret); when unset,
 * every test in this file skips cleanly.
 *
 * Local recipe (requires docker + a reachable MinIO on 127.0.0.1:9000):
 *   just selfhost:minio
 *   MOSOO_SELFHOST_S3_ENDPOINT=http://127.0.0.1:9000 \
 *   MOSOO_SELFHOST_S3_ACCESS_KEY_ID=mosoo \
 *   MOSOO_SELFHOST_S3_SECRET_ACCESS_KEY=mosoosecret \
 *   bun test tests/r2-integration.test.ts
 */
import { describe, expect, test } from "bun:test";

import { createR2BucketLike } from "../src/r2/bucket";
import { S3Client } from "../src/r2/s3";

const endpoint = process.env["MOSOO_SELFHOST_S3_ENDPOINT"];
const accessKeyId = process.env["MOSOO_SELFHOST_S3_ACCESS_KEY_ID"];
const secretAccessKey = process.env["MOSOO_SELFHOST_S3_SECRET_ACCESS_KEY"];

const gated = endpoint && accessKeyId && secretAccessKey ? describe : describe.skip;

gated("r2 / s3 against live MinIO", () => {
  let s3: S3Client | null = null;
  function getS3() {
    if (!s3) {
      s3 = new S3Client({
        endpoint: endpoint!,
        region: process.env["MOSOO_SELFHOST_S3_REGION"] ?? "us-east-1",
        accessKeyId: accessKeyId!,
        secretAccessKey: secretAccessKey!,
      });
    }
    return s3;
  }

  let bucketName = "";
  function getBucket() {
    if (bucketName === "") bucketName = `ms-selfhost-test-${Date.now()}`;
    return createR2BucketLike(getS3(), bucketName);
  }

  test("putBucket + put/get round-trip (text and binary)", async () => {
    const bucket = getBucket();
    await getS3().putBucket(bucket.bucketName);
    await bucket.put("hello.txt", "hello world", {
      httpMetadata: { contentType: "text/plain" },
    });
    const bin = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]);
    await bucket.put("blob.bin", bin);

    const obj = await bucket.get("hello.txt");
    expect(obj).not.toBeNull();
    expect(await obj!.text()).toBe("hello world");
    expect(obj!.httpMetadata.contentType).toBe("text/plain");
    expect(obj!.size).toBe(11);

    const blob = await bucket.get("blob.bin");
    expect(blob).not.toBeNull();
    const bytes = new Uint8Array(await blob!.arrayBuffer());
    expect([...bytes]).toEqual([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]);
  }, 30_000);

  test("head returns size + etag but no body", async () => {
    const bucket = getBucket();
    const h = await bucket.head("hello.txt");
    expect(h).not.toBeNull();
    expect(h!.size).toBe(11);
    expect(h!.httpEtag).toBeTruthy();
  }, 15_000);

  test("delete(array form) removes multiple keys", async () => {
    const bucket = getBucket();
    await bucket.put("rm/a", "1");
    await bucket.put("rm/b", "2");
    await bucket.delete(["rm/a", "rm/b"]);
    expect(await bucket.get("rm/a")).toBeNull();
    expect(await bucket.get("rm/b")).toBeNull();
  }, 15_000);

  test("list prefix + paging (maxKeys 2 → truncated, then follow cursor)", async () => {
    const bucket = getBucket();
    await bucket.put("page/1", "a");
    await bucket.put("page/2", "b");
    await bucket.put("page/3", "c");

    const first = await bucket.list({ prefix: "page/", limit: 2 });
    expect(first.keys.length).toBeLessThanOrEqual(2);
    expect(first.truncated).toBe(true);
    expect(first.cursor).toBeTruthy();

    const next = await bucket.list({ prefix: "page/", cursor: first.cursor! });
    expect(next.keys.length).toBeGreaterThan(0);
    const totalKeys = new Set([...first.keys, ...next.keys].map((k) => k.key));
    expect(totalKeys.has("page/1")).toBe(true);
    expect(totalKeys.has("page/2")).toBe(true);
    expect(totalKeys.has("page/3")).toBe(true);
  }, 20_000);

  test("presign returns a URL string containing a signature", async () => {
    const bucket = getBucket();
    const url = await getS3().presign("GET", bucket.bucketName, "hello.txt", 60);
    expect(url).toContain("X-Amz-Signature");
    expect(url).toContain(`${bucket.bucketName}/hello.txt`);
  }, 10_000);

  test("presign pins URL to configured endpoint origin (path-style)", async () => {
    const bucket = getBucket();
    const url = await getS3().presign("PUT", bucket.bucketName, "backups/u/data.sqsh", 3600);
    const parsed = new URL(url);
    const expectedOrigin = new URL(endpoint!).origin;
    // Host pinning: URL origin matches configured endpoint origin
    expect(parsed.origin).toBe(expectedOrigin);
    // Path-style: /<bucket>/<key>
    expect(parsed.pathname).toBe(`/${bucket.bucketName}/backups/u/data.sqsh`);
    // All six X-Amz params present
    expect(parsed.searchParams.get("X-Amz-Signature")).toBeTruthy();
    expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(parsed.searchParams.get("X-Amz-Credential")).toBeTruthy();
    expect(parsed.searchParams.get("X-Amz-Date")).toBeTruthy();
    expect(parsed.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("3600");
  }, 10_000);

  test("presign: unauthenticated GET fails, signed GET succeeds", async () => {
    const bucket = getBucket();
    await bucket.put("secret.txt", "secret data", {
      httpMetadata: { contentType: "text/plain" },
    });
    const url = await getS3().presign("GET", bucket.bucketName, "secret.txt", 60);
    // Unauthenticated GET (strip query params) should fail
    const baseUrl = url.split("?")[0]!;
    const unauthRes = await fetch(baseUrl);
    const unauthText = await unauthRes.text();
    expect(unauthRes.status).toBeGreaterThanOrEqual(400);
    expect(unauthText).toMatch(/SignatureDoesNotMatch|AccessDenied|InvalidRequest/i);
    // Signed GET should succeed
    const signedRes = await fetch(url);
    expect(signedRes.ok).toBe(true);
    const signedText = await signedRes.text();
    expect(signedText).toBe("secret data");
  }, 15_000);

  test("multipart upload: ≥5 MiB parts round-trip preserves SHA-256", async () => {
    const bucket = getBucket();
    // S3 requires non-final parts to be ≥5 MiB (EntityTooSmall otherwise).
    // Two 5 MiB parts plus a small tail exercises the real constraint while
    // keeping the test reasonably fast.
    const partSize = 5 * 1024 * 1024;
    const tailSize = 200 * 1024;
    const totalSize = 2 * partSize + tailSize;
    const buffer = new Uint8Array(totalSize);
    // Fill with pseudo-random data
    for (let i = 0; i < totalSize; i++) {
      buffer[i] = i % 256;
    }
    // Compute SHA-256 of original buffer
    const originalHash = await crypto.subtle.digest("SHA-256", buffer);
    const originalHashHex = Array.from(new Uint8Array(originalHash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    // Create multipart upload
    const { uploadId } = await bucket.createMultipartUpload("large-file.bin", {
      httpMetadata: { contentType: "application/octet-stream" },
    });

    // Upload 2 full-size parts + a smaller tail part.
    const handle = bucket.resumeMultipartUpload("large-file.bin", uploadId);
    // uploadPart returns `{ partNumber, uploadId, etag }` (widened vs Workers
    // R2UploadedPart per R13 MATCH). The `parts` accumulator includes uploadId
    // to match the handle's widened shape.
    const parts: { partNumber: number; uploadId: string; etag: string }[] = [];
    let offset = 0;
    let partNumber = 1;
    while (offset < totalSize) {
      const end = Math.min(offset + partSize, totalSize);
      const partData = buffer.slice(offset, end);
      const part = await handle.uploadPart(partNumber, partData);
      parts.push(part);
      offset = end;
      partNumber += 1;
    }

    // Complete the upload
    await handle.complete(parts);

    // Download and verify SHA equality
    const obj = await bucket.get("large-file.bin");
    expect(obj).not.toBeNull();
    const downloadedBytes = new Uint8Array(await obj!.arrayBuffer());
    const downloadedHash = await crypto.subtle.digest("SHA-256", downloadedBytes);
    const downloadedHashHex = Array.from(new Uint8Array(downloadedHash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(downloadedHashHex).toBe(originalHashHex);
    expect(downloadedBytes.length).toBe(totalSize);
  }, 60_000);

  test("multipart abort: no object left after abort", async () => {
    const bucket = getBucket();
    const { uploadId } = await bucket.createMultipartUpload("aborted.bin");
    const handle = bucket.resumeMultipartUpload("aborted.bin", uploadId);
    await handle.uploadPart(1, "part1");
    await handle.abort();
    // Object should not exist
    const obj = await bucket.get("aborted.bin");
    expect(obj).toBeNull();
    // Head should also return null
    const head = await bucket.head("aborted.bin");
    expect(head).toBeNull();
  }, 30_000);
});
