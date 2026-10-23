import { describe, expect, test } from "bun:test";

import { parseSelfHostConfig, type SelfHostConfig } from "@mosoo/selfhost/config";

import { DockerSandboxHandle } from "../src/platform/selfhost/sandbox/handle";

// Task 10 backup chain, byte legs re-based on ruling R-P2-36 (Task 14 live probe: the
// internal/ICC-off sandbox nets make container-side presigned curl impossible, so bytes now
// cross HOST-side through the lifecycle bridge's Docker archive routes — the container holds
// zero URLs and zero credentials). cfg construction follows the Task 7/9 fixture family
// (selfhost-sandbox-handle.test.ts / selfhost-sandbox-mount.test.ts). Three surfaces are
// faked: the daemon createArchive leg through the injected fetchImpl on the direct-transport
// origin, the bridge archive legs (GET/PUT /sandbox/sb/archive) through the SAME fetchImpl
// on the bridge origin, and the remaining exec legs (mkdir, unsquashfs, rm) scripted through
// the Task 9 testHooks.exec short-circuit. No curl and no presigned URL appear anywhere.

const raw = {
  stateDir: "/tmp/ms",
  internalToken: "0123456789abcdef0123",
  api: { host: "127.0.0.1", port: 8787, publicOrigin: "http://127.0.0.1:8787" },
  sidecar: { host: "127.0.0.1", port: 8790 },
  emailBridge: { host: "127.0.0.1", port: 8791 },
  objectStorage: {
    endpoint: "http://127.0.0.1:9000",
    region: "us-east-1",
    accessKeyId: "ak",
    secretAccessKey: "sk",
    buckets: { file: "mosoo-file", backup: "mosoo-sandbox-state" },
  },
  queue: {},
  email: { provider: "file", dir: "/tmp/ms/outbox" },
  sandbox: {
    image: "i",
    lifecycleBridge: { host: "127.0.0.1", port: 8799 },
    transport: "direct",
  },
  secrets: {
    betterAuthSecret: "a".repeat(32),
    runtimeActionTokenSecret: "b".repeat(32),
    vaultRootSecret: "c".repeat(32),
  },
};

const cfg = parseSelfHostConfig(JSON.stringify(raw)) as SelfHostConfig;
const BRIDGE_ORIGIN = "http://127.0.0.1:8799"; // lifecycleBridgeUrl(cfg)

const SIZE_BYTES = 1024;
const BACKUP_UUID = "11111111-2222-4444-8888-999999999999";
// deterministic payloads per leg — equality across the transport is a real byte assertion.
const UPLOAD_FILL = 0x5a;
const DOWNLOAD_FILL = 0xa5;

function dataKeyFor(id: string): string {
  return `backups/${id}/data.sqsh`;
}
function metaKeyFor(id: string): string {
  return `backups/${id}/meta.json`;
}

interface HarnessOptions {
  sizeBytes?: number; // fake daemon /api/backup/create answer
  archiveBytesLength?: number; // bytes the fake bridge GET archive leg serves for the sqsh
  failArchiveRead?: boolean; // bridge GET archive leg answers 500 (R-P2-36 upload failure)
  headOverrideSize?: number; // bucket.head returns a wrong size for a stored key
  failExtract?: number; // restore unsquashfs leg exits with this code (M1 pin)
  noBuckets?: boolean; // omit deps.buckets entirely (guard-displacement pin)
  // R-P2-49(1): build the handle with fetchImpl UNDEFINED so the default wrapper fallback
  // must reach the fake through globalThis.fetch (the test installs harness.fakeFetch there).
  defaultFetchFallback?: boolean;
}

interface BackupHarness {
  h: DockerSandboxHandle;
  execs: string[];
  daemonCalls: { path: string; body: any }[];
  bridgeCalls: { method: string; path: string; query: URLSearchParams }[];
  bucketStore: Map<string, Uint8Array | string>;
  deletedKeys: string[];
  containerArchive: Map<string, Uint8Array>;
  metaPuts: { key: string; body: Uint8Array | string; opts: unknown }[];
  fakeFetch: typeof fetch;
}

function makeHarness(opts: HarnessOptions = {}): BackupHarness {
  const sizeBytes = opts.sizeBytes ?? SIZE_BYTES;
  const execs: string[] = [];
  const daemonCalls: { path: string; body: any }[] = [];
  const bridgeCalls: { method: string; path: string; query: URLSearchParams }[] = [];
  const bucketStore = new Map<string, Uint8Array | string>();
  const deletedKeys: string[] = [];
  const containerArchive = new Map<string, Uint8Array>();
  const metaPuts: { key: string; body: Uint8Array | string; opts: unknown }[] = [];

  // fake bridge archive store contents for the create-side GET leg.
  const archiveBytes = new Uint8Array(opts.archiveBytesLength ?? sizeBytes).fill(UPLOAD_FILL);

  const ok = (stdout = ""): any => ({ exitCode: 0, stdout, stderr: "", success: true });
  const failed = (exitCode: number, stderr: string): any => ({
    exitCode,
    stdout: "",
    stderr,
    success: false,
  });

  // fake bucket — Map store with head/get/put/delete; head size is overridable (I2 pin).
  const bucket = {
    bucketName: cfg.objectStorage.buckets.backup,
    head: async (key: string) => {
      const body = bucketStore.get(key);
      if (body === undefined) return null;
      const size = typeof body === "string" ? body.length : body.byteLength;
      return { key, size: opts.headOverrideSize ?? size };
    },
    get: async (key: string) => {
      const body = bucketStore.get(key);
      if (body === undefined) return null;
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
      return {
        key,
        body,
        text: async () => (typeof body === "string" ? body : new TextDecoder().decode(body)),
        arrayBuffer: async () => bytes.buffer,
      };
    },
    put: async (key: string, body: Uint8Array | string, putOpts?: unknown) => {
      bucketStore.set(key, body);
      metaPuts.push({ key, body, opts: putOpts });
      return { key, etag: "put-etag" };
    },
    delete: async (keyOrKeys: string | string[]) => {
      const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
      for (const key of keys) {
        deletedKeys.push(key);
        bucketStore.delete(key);
      }
    },
  };

  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === BRIDGE_ORIGIN) {
      // R-P2-36 host-mediated byte legs: GET pulls one container file back, PUT pushes raw
      // request bytes into ?path= as ?name= (the exact shape handle must send).
      const method = (init?.method ?? "GET").toUpperCase();
      bridgeCalls.push({ method, path: url.pathname, query: url.searchParams });
      if (url.pathname !== "/sandbox/sb/archive") {
        return new Response("bridge-unmapped", { status: 500 });
      }
      if (method === "GET") {
        if (opts.failArchiveRead === true) {
          return new Response("archive read boom", { status: 500 });
        }
        return new Response(archiveBytes.slice(), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      if (method === "PUT") {
        const dir = url.searchParams.get("path") ?? "";
        const name = url.searchParams.get("name") ?? "";
        const bytes = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
        containerArchive.set(`${dir}/${name}`, bytes);
        return new Response(null, { status: 204 });
      }
      return new Response("bridge-method-unmapped", { status: 500 });
    }
    daemonCalls.push({
      path: url.pathname,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    if (url.pathname === "/api/backup/create") return Response.json({ sizeBytes });
    return new Response("unmapped", { status: 500 });
  }) as typeof fetch;

  const h = new DockerSandboxHandle({
    sandboxId: "sb",
    cfg,
    ...(opts.noBuckets === true ? {} : { buckets: { BACKUP_BUCKET: bucket as any } }),
    resolveSessionIp: async () => "127.0.0.1",
    ...(opts.defaultFetchFallback === true ? {} : { fetchImpl: fakeFetch }),
    testHooks: {
      exec: async (cmd: string) => {
        execs.push(cmd);
        if (cmd.startsWith("/usr/bin/unsquashfs ") && opts.failExtract !== undefined) {
          return failed(opts.failExtract, "unsquashfs: failed to extract archive");
        }
        return ok(); // mkdir -p and rm -f legs succeed (unsquashfs unless failExtract pins it)
      },
    },
  });
  return {
    h,
    execs,
    daemonCalls,
    bridgeCalls,
    bucketStore,
    deletedKeys,
    containerArchive,
    metaPuts,
    fakeFetch,
  };
}

interface SeededMeta {
  id: string;
  dir: string;
  name: string | null;
  sizeBytes: number;
  ttl: number | null;
  createdAt: number;
}

function seedMeta(
  bucketStore: Map<string, Uint8Array | string>,
  overrides?: Partial<SeededMeta>,
): SeededMeta {
  const meta: SeededMeta = {
    id: BACKUP_UUID,
    dir: "/workspace",
    name: null,
    sizeBytes: SIZE_BYTES,
    ttl: null,
    createdAt: Date.now(),
    ...overrides,
  };
  bucketStore.set(metaKeyFor(meta.id), JSON.stringify(meta));
  return meta;
}

function seedRestoreData(bucketStore: Map<string, Uint8Array | string>, bytes = SIZE_BYTES): void {
  bucketStore.set(dataKeyFor(BACKUP_UUID), new Uint8Array(bytes).fill(DOWNLOAD_FILL));
}

// extract the backup id the fake daemon archived (it only ever sees it via the create body).
function createdId(daemonCalls: { path: string; body: any }[]): string {
  const body = daemonCalls.find((c) => c.path === "/api/backup/create")!.body as {
    archivePath: string;
  };
  return body.archivePath.match(/\/var\/backups\/([0-9a-f-]{36})\.sqsh/u)![1]!;
}

describe("createBackup chain (I1/I2/I5, R-P2-36 host byte leg)", () => {
  test("createBackup happy path: daemon create, bridge archive GET, bucket put, head verify, meta put last, archive cleaned", async () => {
    const { h, execs, daemonCalls, bridgeCalls, bucketStore, metaPuts } = makeHarness();
    const r = await h.createBackup({ dir: "/workspace", ttl: 3600 });
    expect(r.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.dir).toBe("/workspace");
    expect(daemonCalls.find((c) => c.path === "/api/backup/create")!.body).toEqual({
      dir: "/workspace",
      archivePath: `/var/backups/${r.id}.sqsh`,
      gitignore: false,
      excludes: [],
    });
    // R-P2-36 upload leg: the bytes are read back host-side through the bridge archive route.
    const get = bridgeCalls.find((c) => c.method === "GET" && c.path === "/sandbox/sb/archive")!;
    expect(get.query.get("path")).toBe(`/var/backups/${r.id}.sqsh`);
    // no container-side upload transport survives this chain
    expect(execs.some((c) => c.includes("curl"))).toBe(false);
    expect(execs.some((c) => c.includes("X-Amz-Signature"))).toBe(false);
    // the stored data object is exactly the bytes the bridge returned (byte-exact transfer)
    const data = bucketStore.get(dataKeyFor(r.id))!;
    expect(data).toBeInstanceOf(Uint8Array);
    expect((data as Uint8Array).byteLength).toBe(SIZE_BYTES);
    expect((data as Uint8Array)[0]).toBe(UPLOAD_FILL);
    // meta stays the LAST bucket write (I1 visibility): data put strictly precedes meta put
    const dataPutIdx = metaPuts.findIndex((p) => p.key === dataKeyFor(r.id));
    const metaPutIdx = metaPuts.findIndex((p) => p.key === metaKeyFor(r.id));
    expect(dataPutIdx).toBeGreaterThanOrEqual(0);
    expect(metaPutIdx).toBeGreaterThan(dataPutIdx);
    const meta = JSON.parse(bucketStore.get(metaKeyFor(r.id))! as string) as Record<
      string,
      unknown
    >;
    expect(meta).toMatchObject({
      id: r.id,
      dir: "/workspace",
      name: null,
      sizeBytes: 1024,
      ttl: 3600,
    });
    // plan pins createdAt as a ms number (unlike the CF SDK's ISO string).
    expect(typeof meta["createdAt"]).toBe("number");
    expect(metaPuts[metaPutIdx]!.opts).toEqual({
      httpMetadata: { contentType: "application/json" },
    });
    expect(execs.some((c) => c === `rm -f '/var/backups/${r.id}.sqsh'`)).toBe(true);
  });

  // R-P2-49(1) wiring pin (the platform half lives in selfhost-fetch-receiver-workerd.test.ts):
  // with fetchImpl undefined the constructor's default fallback — the wrapper arrow whose bare
  // inner call is workerd-legal — must still route every handle leg to global fetch. Installing
  // the harness fake on globalThis.fetch and running the full createBackup chain (whose
  // #bridgeGetArchive leg failed with "Illegal invocation" in RUN-4) proves the fallback reaches
  // the same fake bridge/daemon. Bun cannot reproduce the receiver throw itself — hence the
  // workerd twin of this semantics.
  test("R-P2-49(1) fetchImpl undefined ⇒ default wrapper fallback still routes the bridge-GET-archive chain to global fetch", async () => {
    const f = makeHarness({ defaultFetchFallback: true });
    const realFetch = globalThis.fetch;
    globalThis.fetch = f.fakeFetch;
    try {
      const r = await f.h.createBackup({ dir: "/workspace" });
      const get = f.bridgeCalls.find((c) => c.method === "GET" && c.path === "/sandbox/sb/archive");
      expect(get).toBeDefined();
      expect(get!.query.get("path")).toBe(`/var/backups/${r.id}.sqsh`);
      expect(f.daemonCalls.some((c) => c.path === "/api/backup/create")).toBe(true);
      expect(f.bucketStore.has(metaKeyFor(r.id))).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("createBackup without ttl stores meta.ttl null and returns {dir, id}", async () => {
    const { h, bucketStore } = makeHarness();
    const r = await h.createBackup({ dir: "/tmp/iso" });
    const meta = JSON.parse(bucketStore.get(metaKeyFor(r.id))! as string) as Record<
      string,
      unknown
    >;
    expect(meta["ttl"]).toBeNull();
    expect(meta["dir"]).toBe("/tmp/iso");
  });

  test("dir whitelist enforced (I5)", async () => {
    const { h, daemonCalls, bridgeCalls, execs } = makeHarness();
    await expect(h.createBackup({ dir: "/etc" })).rejects.toThrow(/outside the allowed prefixes/);
    // boundary check: a non-boundary prefix match must not pass ("/workspaces" is not under "/workspace").
    await expect(h.createBackup({ dir: "/workspaces" })).rejects.toThrow(
      /outside the allowed prefixes/,
    );
    expect(daemonCalls).toEqual([]);
    expect(bridgeCalls).toEqual([]);
    expect(execs).toEqual([]);
  });

  test("bridge archive read failure ⇒ both keys deleted (nothing written yet ⇒ delete still called best-effort) + archive cleaned + rethrow (I1)", async () => {
    const { h, execs, daemonCalls, bridgeCalls, bucketStore, deletedKeys } = makeHarness({
      failArchiveRead: true,
    });
    // error vocabulary mirrors the inspect idiom: status + short body (R-P2-36 replaces the
    // curl-stderr composition `backup upload failed: …`).
    await expect(h.createBackup({ dir: "/workspace" })).rejects.toThrow(
      /sandbox archive read failed: 500 archive read boom/,
    );
    const id = createdId(daemonCalls);
    expect(bridgeCalls.filter((c) => c.method === "GET").length).toBe(1);
    expect(deletedKeys).toEqual([dataKeyFor(id), metaKeyFor(id)]);
    expect(execs.some((c) => c === `rm -f '/var/backups/${id}.sqsh'`)).toBe(true);
    expect(bucketStore.size).toBe(0);
  });

  test("archive bytes disagree with daemon sizeBytes ⇒ transfer mismatch fails before any put (I2, R-P2-36 sanity)", async () => {
    const { h, execs, daemonCalls, bucketStore, deletedKeys, metaPuts } = makeHarness({
      archiveBytesLength: 999, // daemon claims 1024 — the host-side copy is provably corrupt
    });
    await expect(h.createBackup({ dir: "/workspace" })).rejects.toThrow(
      /backup transfer size mismatch/,
    );
    const id = createdId(daemonCalls);
    // failed before the first bucket write: no data/meta put, keys still best-effort deleted,
    // archive cleaned.
    expect(metaPuts).toEqual([]);
    expect(bucketStore.size).toBe(0);
    expect(deletedKeys).toEqual([dataKeyFor(id), metaKeyFor(id)]);
    expect(execs.some((c) => c === `rm -f '/var/backups/${id}.sqsh'`)).toBe(true);
  });

  test("head size mismatch ⇒ cleanup deletes data key + archive, throws verification (I1+I2)", async () => {
    const { h, execs, daemonCalls, bucketStore, deletedKeys } = makeHarness({
      headOverrideSize: 999,
    });
    await expect(h.createBackup({ dir: "/workspace" })).rejects.toThrow(/size verification failed/);
    const id = createdId(daemonCalls);
    expect(bucketStore.has(dataKeyFor(id))).toBe(false);
    expect(bucketStore.size).toBe(0); // meta was never written (visibility ordering)
    expect(deletedKeys).toEqual([dataKeyFor(id), metaKeyFor(id)]);
    expect(execs.some((c) => c === `rm -f '/var/backups/${id}.sqsh'`)).toBe(true);
  });

  test("no backup bucket injected ⇒ real method error path, not the dropped-in-v1 guard", async () => {
    const { h, daemonCalls, bridgeCalls } = makeHarness({ noBuckets: true });
    const error = await h.createBackup({ dir: "/workspace" }).then(
      () => null,
      (thrown: unknown) => thrown as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain("unknown bucket for sandbox backup");
    expect(error!.message).not.toContain("dropped in v1");
    // the guard was displaced before the daemon leg ran (Task 9 sibling pin: bucket resolution
    // precedes container work so a failed backup never leaves an orphan archive).
    expect(daemonCalls).toEqual([]);
    expect(bridgeCalls).toEqual([]);
  });
});

describe("restoreBackup chain (I2/I3/I4/I5, R-P2-36 host byte leg)", () => {
  test("restore happy path: bucket get → bridge archive PUT (byte-exact) → unsquashfs -f -d verbatim → archive rm (I3)", async () => {
    const { h, execs, bridgeCalls, containerArchive, deletedKeys, bucketStore } = makeHarness();
    seedMeta(bucketStore);
    seedRestoreData(bucketStore);
    const r = await h.restoreBackup({ dir: "/workspace", id: BACKUP_UUID });
    expect(r).toEqual({ dir: "/workspace", id: BACKUP_UUID });
    // download leg is provider-side now: bucket read + bridge archive PUT, no curl/URL at all
    expect(execs.some((c) => c.includes("curl"))).toBe(false);
    const put = bridgeCalls.find((c) => c.method === "PUT" && c.path === "/sandbox/sb/archive")!;
    expect(put.query.get("path")).toBe("/var/backups");
    expect(put.query.get("name")).toBe(`${BACKUP_UUID}.sqsh`);
    // the bytes that reached the container are exactly the stored object (atomic per-file PUT)
    const landed = containerArchive.get(`/var/backups/${BACKUP_UUID}.sqsh`)!;
    expect(landed.byteLength).toBe(SIZE_BYTES);
    expect(landed[0]).toBe(DOWNLOAD_FILL);
    // staging dir leg survives (the archive PUT extracts INTO an existing directory)
    expect(execs).toContain(`mkdir -p '/var/backups'`);
    expect(execs.some((c) => c.startsWith(`/usr/bin/unsquashfs -f -d '/workspace'`))).toBe(true);
    expect(execs).toContain(`rm -f '/var/backups/${BACKUP_UUID}.sqsh'`);
    // a successful restore never deletes the stored backup objects
    expect(deletedKeys).toEqual([]);
  });

  test("restore expired meta throws without touching container (I4)", async () => {
    const { h, execs, bridgeCalls, bucketStore } = makeHarness();
    seedMeta(bucketStore, { ttl: 1, createdAt: Date.now() - 10_000 });
    await expect(h.restoreBackup({ dir: "/workspace", id: BACKUP_UUID })).rejects.toThrow(
      /has expired/,
    );
    expect(execs.length).toBe(0);
    expect(bridgeCalls.length).toBe(0);
  });

  test("restore meta not found throws backup ${id} not found", async () => {
    const { h, execs } = makeHarness();
    await expect(h.restoreBackup({ dir: "/workspace", id: BACKUP_UUID })).rejects.toThrow(
      `backup ${BACKUP_UUID} not found`,
    );
    expect(execs.length).toBe(0);
  });

  test("restore id validation pins the UUID shape", async () => {
    const { h, execs } = makeHarness();
    await expect(h.restoreBackup({ dir: "/workspace", id: "not-a-uuid" })).rejects.toThrow(
      /sandbox backup id must be a UUID/,
    );
    expect(execs.length).toBe(0);
  });

  test("restore dir whitelist enforced (I5, spec §4.2 transcribes the same guard function restore-side)", async () => {
    const { h, execs, bucketStore } = makeHarness();
    seedMeta(bucketStore);
    await expect(h.restoreBackup({ dir: "/etc", id: BACKUP_UUID })).rejects.toThrow(
      /outside the allowed prefixes/,
    );
    expect(execs.length).toBe(0);
  });

  test("restore stored size mismatch ⇒ throws before any container leg, archive never extracted (I2)", async () => {
    const { h, execs, bridgeCalls, containerArchive, bucketStore } = makeHarness();
    seedMeta(bucketStore);
    seedRestoreData(bucketStore, 999); // object disagrees with meta.sizeBytes (1024)
    await expect(h.restoreBackup({ dir: "/workspace", id: BACKUP_UUID })).rejects.toThrow(
      /size verification failed/,
    );
    // R-P2-36 verification moved host-side: the mismatch is caught before the archive PUT, so
    // the container sees NOTHING (supersedes the old tmp-file rm — there is no tmp file).
    expect(execs.length).toBe(0);
    expect(bridgeCalls.length).toBe(0);
    expect(containerArchive.size).toBe(0);
    expect(execs.some((c) => c.startsWith("/usr/bin/unsquashfs"))).toBe(false);
  });

  test("restore missing data object fails the same size verification leg (I2)", async () => {
    const { h, execs, bridgeCalls, bucketStore } = makeHarness();
    seedMeta(bucketStore); // meta only — the data object was never stored (download-failure analog)
    await expect(h.restoreBackup({ dir: "/workspace", id: BACKUP_UUID })).rejects.toThrow(
      /size verification failed/,
    );
    expect(execs.some((c) => c.startsWith("/usr/bin/unsquashfs"))).toBe(false);
    expect(bridgeCalls.length).toBe(0);
  });

  // M1 duty (task-10 review Minor-1): pin the extract-side fail-closed gate Task 10 implemented
  // but left untested — a verified archive that unsquashfs refuses must never report restored.
  test("restore extract failure pins `backup restore failed: exit N` (fail-closed, no success)", async () => {
    const { h, execs, bucketStore } = makeHarness({ failExtract: 3 });
    seedMeta(bucketStore);
    seedRestoreData(bucketStore);
    await expect(h.restoreBackup({ dir: "/workspace", id: BACKUP_UUID })).rejects.toThrow(
      "backup restore failed: exit 3",
    );
    expect(execs.some((c) => c.startsWith(`/usr/bin/unsquashfs -f -d '/workspace'`))).toBe(true);
    // the throw precedes the archive cleanup leg — a failed restore keeps the staged archive
    // (the chain surface error is the extract failure, not a swallowed post-step).
    expect(execs).not.toContain(`rm -f '/var/backups/${BACKUP_UUID}.sqsh'`);
  });
});
