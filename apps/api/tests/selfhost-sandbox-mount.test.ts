import { describe, expect, test } from "bun:test";

import { parseSelfHostConfig, type SelfHostConfig } from "@mosoo/selfhost/config";

import { DockerSandboxHandle } from "../src/platform/selfhost/sandbox/handle";

// Task 9 mount surface. cfg construction follows the Task 7 fixture family
// (selfhost-sandbox-handle.test.ts); the mount/unmount implementation only ever reaches the
// container through this.exec / this.writeFile, and the testHooks below short-circuit both —
// the daemon never participates.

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

// fake bucket + fake daemon（记录 exec/writeFile 序列；df 输出可注入）
function makeHarness(opts?: { availKB?: number; failOnKey?: string }) {
  const written: Array<{ path: string; content: string }> = [];
  const execs: string[] = [];
  const bucket = {
    list: async ({ prefix, cursor }: any) =>
      cursor === undefined
        ? {
            objects: [
              { key: `${prefix}a.txt`, size: 5 },
              { key: `${prefix}sub/b.bin`, size: 7 },
            ],
            truncated: true,
            cursor: "p2",
          }
        : { objects: [{ key: `${prefix}../escape`, size: 1 }], truncated: false },
    get: async (key: string) =>
      key.includes("escape")
        ? { arrayBuffer: async () => new TextEncoder().encode("X").buffer }
        : {
            arrayBuffer: async () =>
              new TextEncoder().encode(key.endsWith(".txt") ? "hello" : "bytes7!").buffer,
          },
  };
  const h = new DockerSandboxHandle({
    sandboxId: "sb",
    cfg,
    buckets: { FILE_BUCKET: bucket as any },
    testHooks: {
      exec: async (cmd: string) => {
        execs.push(cmd);
        return {
          exitCode: 0,
          stdout: opts?.availKB === undefined ? "8388608" : String(opts.availKB),
          stderr: "",
          success: true,
        };
      },
      writeFile: async (path: string, content: string) => {
        if (opts?.failOnKey !== undefined && content.includes(opts.failOnKey)) {
          throw new Error("write failed");
        }
        written.push({ path, content });
      },
    },
  });
  return { h, written, execs };
}

describe("mountBucket materialization", () => {
  test("pages list, skips traversal keys, base64-writes files under mountPath, records marker", async () => {
    const { h, written, execs } = makeHarness();
    await h.mountBucket("FILE_BUCKET", "/mnt/files", {
      localBucket: true,
      prefix: "/session/s1/attachment/",
    });
    expect(written.map((w) => w.path)).toEqual(["/mnt/files/a.txt", "/mnt/files/sub/b.bin"]);
    expect(execs.some((c) => c.includes("/var/mosoo/mounts/"))).toBe(true);
  });

  // Mac PoC 2026-10-22: ensureSessionResourcesMounted passes the prefix through
  // normalizeRuntimeSandboxBucketPrefix, which FORCES a leading "/", while createFileObjectKey
  // stores keys without one (`session/<id>/attachment/<fileId>/<name>`). R2/MinIO prefix matching
  // is literal, so forwarding the raw prefix lists zero keys and the mount "succeeds" as an empty
  // directory — the agent saw exactly that. This fake honors literal semantics (unlike makeHarness
  // above, whose `${prefix}` concatenation self-satisfies any prefix).
  test("leading-slash mount prefix still materializes slash-free bucket keys", async () => {
    const inventory = [
      { key: "session/s1/attachment/F1/屏幕截图 2025-09-29 171244.png", size: 7 },
      { key: "session/s1/attachment/F2/a.txt", size: 5 },
      { key: "session/s2/attachment/F3/other.txt", size: 5 },
    ];
    const listed: string[] = [];
    const written: Array<{ path: string; content: string }> = [];
    const bucket = {
      list: async ({ prefix }: any) => {
        listed.push(prefix);
        return {
          keys: inventory.filter((item) => item.key.startsWith(prefix)),
          truncated: false,
          cursor: null,
        };
      },
      get: async () => ({ arrayBuffer: async () => new TextEncoder().encode("bytes7!").buffer }),
    };
    const h = new DockerSandboxHandle({
      sandboxId: "sb",
      cfg,
      buckets: { FILE_BUCKET: bucket as any },
      testHooks: {
        exec: async () => ({ exitCode: 0, stdout: "8388608", stderr: "", success: true }),
        writeFile: async (path: string, content: string) => {
          written.push({ path, content });
        },
      },
    });
    await h.mountBucket("FILE_BUCKET", "/mnt/files", {
      localBucket: true,
      prefix: "/session/s1/attachment/",
    });
    // The bucket sees a queryable prefix, not the FUSE-lane leading slash…
    expect(listed).toEqual(["session/s1/attachment/"]);
    // …and only that session's attachments land, non-ASCII names and spaces intact.
    expect(written.map((w) => w.path)).toEqual([
      "/mnt/files/F1/屏幕截图 2025-09-29 171244.png",
      "/mnt/files/F2/a.txt",
    ]);
  });

  test("non-localBucket option throws ruling R-P2-9 guard", async () => {
    const { h } = makeHarness();
    await expect(
      h.mountBucket("FILE_BUCKET", "/mnt/x", {
        credentialProxy: true,
        endpoint: "https://api.r2.cloudflarestorage.com",
        localBucket: false,
        provider: "r2",
        prefix: "p",
      } as any),
    ).rejects.toThrow(/self-host mount requires localBucket mode/);
  });

  test("quota guard: tiny df aborts before any write", async () => {
    const { h, written } = makeHarness({ availKB: 1 });
    await expect(
      h.mountBucket("FILE_BUCKET", "/mnt/f", { localBucket: true, prefix: "p/" }),
    ).rejects.toThrow(/insufficient sandbox disk space/);
    expect(written).toEqual([]);
  });

  test("mid-write failure rolls back mount dir and rethrows (I1)", async () => {
    // failOnKey pins the plan fake's target object (b.bin); the hook sees the base64 payload
    // that the plan mandates for /api/write, so the needle is b64("bytes7!"...) = "Ynl0ZXM3...".
    const { h, execs } = makeHarness({ failOnKey: "Ynl0ZXM3" });
    await expect(
      h.mountBucket("FILE_BUCKET", "/mnt/f", { localBucket: true, prefix: "p/" }),
    ).rejects.toThrow("write failed");
    expect(
      execs.some(
        (c) => /^rm -rf '.\/mnt\/f'|rm -rf '\/mnt\/f'/.test(c) || c.includes("rm -rf '/mnt/f'"),
      ),
    ).toBe(true);
  });
});

describe("unmountBucket", () => {
  test("un-bookkeeped path throws the verbatim SDK string (Review Focus #5)", async () => {
    const { h } = makeHarness();
    await expect(h.unmountBucket("/mnt/never")).rejects.toThrow(
      new Error("No active mount found at path: /mnt/never"),
    );
  });

  test("mounted path: rm -rf mount + rm marker", async () => {
    const { h, execs } = makeHarness();
    await h.mountBucket("FILE_BUCKET", "/mnt/f", { localBucket: true, prefix: "p/" });
    await h.unmountBucket("/mnt/f");
    expect(execs.filter((c) => c.includes("rm -rf '")).length).toBeGreaterThanOrEqual(1);
    expect(execs.some((c) => c.includes("/var/mosoo/mounts/"))).toBe(true);
  });

  // Cross-process semantics (brief note: the marker, not the Map mirror, is the accounting
  // source of truth). A JS `#activeMounts` field cannot be cleared from test code, so the
  // memory-miss leg is pinned with a second handle over a marker store shared by both handles
  // — handle #2 has an empty mirror by construction, exactly the restart/other-worker case.
  test("handle with an empty mirror unmounts via the cat marker fallback", async () => {
    const markers = new Map<string, string>();
    const execs: string[] = [];
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", success: true });
    const deps = {
      sandboxId: "sb",
      cfg,
      buckets: {
        FILE_BUCKET: {
          list: async ({ prefix }: any) => ({
            objects: [{ key: `${prefix}a.txt`, size: 5 }],
            truncated: false,
          }),
          get: async () => ({ arrayBuffer: async () => new TextEncoder().encode("hello").buffer }),
        } as any,
      },
      testHooks: {
        exec: async (cmd: string) => {
          execs.push(cmd);
          const printf = /printf '%s' '(.*)' > '([^']+)'/.exec(cmd);
          if (printf !== null) {
            markers.set(printf[2], printf[1]);
            return ok();
          }
          const cat = /^cat '([^']+)'/.exec(cmd);
          if (cat !== null) {
            const value = markers.get(cat[1]);
            return value === undefined
              ? { exitCode: 1, stdout: "", stderr: "cat: no such file", success: false }
              : ok(value);
          }
          return ok("8388608"); // df and every other leg succeed
        },
        writeFile: async () => {},
      },
    };
    const first = new DockerSandboxHandle(deps);
    await first.mountBucket("FILE_BUCKET", "/mnt/x", { localBucket: true, prefix: "p/" });
    const second = new DockerSandboxHandle(deps);
    await second.unmountBucket("/mnt/x"); // must not throw — marker read backs the empty mirror
    expect(execs.filter((c) => c.startsWith("cat '"))).toHaveLength(1);
    expect(execs.some((c) => c.includes(`rm -rf '/mnt/x'`))).toBe(true);
    expect(execs.some((c) => c.includes("rm -f '/var/mosoo/mounts/"))).toBe(true);
  });
});

// Review R1 (Important-1): the daemon answers 200 on a non-zero exit (daemon-client.ts:95), so
// every accounting-mutating exec leg must gate on `.success` or a half-recorded mount reports
// success. These harnesses inject per-command failures through the same testHooks surface.
type InjectedFailure = "marker" | "chmod" | "rm" | "dfExit" | "dfGarbage";

function makeFailureHarness(fail: InjectedFailure) {
  const written: Array<{ path: string; content: string }> = [];
  const execs: string[] = [];
  const failed = (exitCode: number, stderr: string) => ({
    exitCode,
    stdout: "",
    stderr,
    success: false,
  });
  const bucket = {
    list: async ({ prefix }: any) => ({
      objects: [{ key: `${prefix}a.txt`, size: 5 }],
      truncated: false,
    }),
    get: async () => ({ arrayBuffer: async () => new TextEncoder().encode("hello").buffer }),
  };
  const h = new DockerSandboxHandle({
    sandboxId: "sb",
    cfg,
    buckets: { FILE_BUCKET: bucket as any },
    testHooks: {
      exec: async (cmd: string) => {
        execs.push(cmd);
        if (fail === "dfExit" && cmd.startsWith("df ")) return failed(1, "df: /: No such file");
        if (fail === "dfGarbage" && cmd.startsWith("df ")) {
          return { exitCode: 0, stdout: "not df output", stderr: "", success: true };
        }
        if (fail === "marker" && cmd.includes(`printf '%s'`)) return failed(1, "disk full");
        if (fail === "chmod" && cmd.startsWith("find "))
          return failed(1, "Operation not permitted");
        if (fail === "rm" && cmd.startsWith("rm -rf")) return failed(1, "Device or resource busy");
        return { exitCode: 0, stdout: "8388608", stderr: "", success: true };
      },
      writeFile: async (path: string, content: string) => {
        written.push({ path, content });
      },
    },
  });
  return { h, written, execs };
}

describe("mount accounting fail-closed (review R1)", () => {
  test("marker write failure rolls back the materialized tree and never reports success", async () => {
    const { h, written, execs } = makeFailureHarness("marker");
    await expect(
      h.mountBucket("FILE_BUCKET", "/mnt/f", { localBucket: true, prefix: "p/" }),
    ).rejects.toThrow(/sandbox mount marker write failed: exit 1/);
    // Files really were materialized before the accounting leg failed — the rollback must undo them.
    expect(written.map((w) => w.path)).toEqual(["/mnt/f/a.txt"]);
    expect(execs.some((c) => c.includes(`rm -rf '/mnt/f' && rm -f '/var/mosoo/mounts/`))).toBe(
      true,
    );
    // No marker ⇒ no success, mirror included: the unmount falls to the cat leg and the generic
    // fake marker content is unparseable, so the verbatim no-active-mount error surfaces. Had the
    // implementation wrongly recorded the mount, this unmount would resolve instead.
    await expect(h.unmountBucket("/mnt/f")).rejects.toThrow(
      new Error("No active mount found at path: /mnt/f"),
    );
  });

  test("read-only chmod failure rejects with rollback while the mount is still being established", async () => {
    const { h, execs } = makeFailureHarness("chmod");
    await expect(
      h.mountBucket("FILE_BUCKET", "/mnt/f", { localBucket: true, prefix: "p/", readOnly: true }),
    ).rejects.toThrow(/sandbox mount chmod failed: exit 1/);
    expect(execs.some((c) => c.startsWith(`find '/mnt/f' -type f -exec chmod a-w`))).toBe(true);
    expect(execs.some((c) => c.includes(`rm -rf '/mnt/f' && rm -f '/var/mosoo/mounts/`))).toBe(
      true,
    );
    // Same mirror discipline as the marker leg: a rolled-back mount must not stay bookkeeped.
    await expect(h.unmountBucket("/mnt/f")).rejects.toThrow(
      new Error("No active mount found at path: /mnt/f"),
    );
  });

  test("unmount cleanup failure rejects with the cleanup wording and keeps the mirror entry", async () => {
    const { h, execs } = makeFailureHarness("rm");
    await h.mountBucket("FILE_BUCKET", "/mnt/f", { localBucket: true, prefix: "p/" });
    await expect(h.unmountBucket("/mnt/f")).rejects.toThrow(
      /sandbox unmount cleanup failed: exit 1/,
    );
    // Retry stays honest: the entry was KEPT, so the second unmount goes straight to cleanup
    // (marker miss ⇒ drop-on-failure would cat instead and surface "No active mount").
    await expect(h.unmountBucket("/mnt/f")).rejects.toThrow(/sandbox unmount cleanup failed/);
    expect(execs.filter((c) => c.startsWith("cat '"))).toHaveLength(0);
    // Teardown runs as ONE command so path and marker can never diverge mid-cleanup.
    expect(
      execs.filter((c) => c.includes(`rm -rf '/mnt/f' && rm -f '/var/mosoo/mounts/`)).length,
    ).toBeGreaterThanOrEqual(2);
  });

  test("stalled list cursor fails the inventory closed instead of mounting a partial view", async () => {
    for (const mode of ["missing", "unchanged"] as const) {
      const bucket = {
        list: async () =>
          mode === "missing"
            ? { objects: [{ key: "p/a.txt", size: 5 }], truncated: true }
            : { objects: [{ key: "p/a.txt", size: 5 }], truncated: true, cursor: "p1" },
        get: async () => ({ arrayBuffer: async () => new TextEncoder().encode("hello").buffer }),
      };
      const written: string[] = [];
      const h = new DockerSandboxHandle({
        sandboxId: "sb",
        cfg,
        buckets: { FILE_BUCKET: bucket as any },
        testHooks: {
          exec: async () => ({ exitCode: 0, stdout: "8388608", stderr: "", success: true }),
          writeFile: async (path: string) => {
            written.push(path);
          },
        },
      });
      await expect(
        h.mountBucket("FILE_BUCKET", "/mnt/f", { localBucket: true, prefix: "p/" }),
      ).rejects.toThrow(/mount inventory failed/);
      expect(written).toEqual([]);
    }
  });

  test("df non-zero exit fails closed before any write", async () => {
    const { h, written } = makeFailureHarness("dfExit");
    await expect(
      h.mountBucket("FILE_BUCKET", "/mnt/f", { localBucket: true, prefix: "p/" }),
    ).rejects.toThrow(/sandbox disk space check failed: df exit 1/);
    expect(written).toEqual([]);
  });

  test("unparseable df output fails closed before any write", async () => {
    const { h, written } = makeFailureHarness("dfGarbage");
    await expect(
      h.mountBucket("FILE_BUCKET", "/mnt/f", { localBucket: true, prefix: "p/" }),
    ).rejects.toThrow(/sandbox disk space check failed: could not parse df output/);
    expect(written).toEqual([]);
  });
});
