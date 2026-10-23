import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";

import { parseSelfHostConfig } from "../src/config";
import { buildNetworkBody } from "../src/sandbox/create-spec";
import { ensureSquid, renderSquidConf, SQUID_CONTAINER_NAME } from "../src/sandbox/squid";

// base fixture replicated from tests/config.test.ts `base` + sandbox key (same family as
// sandbox-create-spec.test.ts / sandbox-lifecycle-bridge.test.ts), per controller note:
// brief Step-1 `raw` follows the real key shape, only the `sandbox` key is asserted here.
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
  sandbox: { image: "mosoo-driver:plan2" },
  secrets: {
    betterAuthSecret: "a".repeat(32),
    runtimeActionTokenSecret: "b".repeat(32),
    vaultRootSecret: "c".repeat(32),
  },
};

describe("renderSquidConf", () => {
  const conf = renderSquidConf(parseSelfHostConfig(JSON.stringify(raw))!);
  // R-P2-45 live-proven layer 2 (no http_port ⇒ "No forward-proxy ports configured" FATAL)
  // and layer 3 (access_log stdio:/dev/stdout ⇒ post-privilege-drop "Cannot open '/dev/stdout'"
  // FATAL; the image entrypoint's own pattern is tail -F on the file log).
  test("R-P2-45: http_port first, daemon: file access log, never stdio", () => {
    expect(conf.split("\n")[0]).toBe("http_port 3128");
    expect(conf).toContain("access_log daemon:/var/log/squid/access.log");
    expect(conf).not.toContain("stdio:");
  });
  test("deny rules precede allow all; private/ULA/link-local/reserved ports covered (spec §3.1)", () => {
    const denyIdx = conf.indexOf("http_access allow all");
    for (const needle of [
      "http_access deny mosoo_rfc1918",
      "http_access deny mosoo_ula",
      "http_access deny mosoo_linklocal",
      "http_access deny mosoo_reserved_ports",
    ]) {
      expect(conf.indexOf(needle)).toBeGreaterThan(-1);
      expect(conf.indexOf(needle)).toBeLessThan(denyIdx);
    }
    expect(conf).toContain("acl mosoo_rfc1918 dst 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16");
    expect(conf).toContain("acl mosoo_linklocal dst 169.254.0.0/16");
  });
  test("egress none ⇒ throw", () => {
    const cfg = parseSelfHostConfig(
      JSON.stringify({ ...raw, sandbox: { image: "i", egress: { mode: "none" } } }),
    )!;
    expect(() => renderSquidConf(cfg)).toThrow(/not in proxy mode/);
  });
  test("extraPorts 追加到 SSL_ports/Safe_ports；默认渲染逐字节不变（无存量部署漂移）", () => {
    // Byte-stability guard: deployments without the knob must keep the exact historical ACL
    // lines, otherwise every restart would look like a conf drift and fire a reconfigure push.
    const baseConf = renderSquidConf(parseSelfHostConfig(JSON.stringify(raw))!);
    expect(baseConf).toContain("acl SSL_ports port 443\n");
    expect(baseConf).toContain("acl Safe_ports port 80 443 8080 3128\n");
    const cfg = parseSelfHostConfig(
      JSON.stringify({
        ...raw,
        sandbox: {
          image: "i",
          egress: {
            mode: "proxy",
            proxyOrigin: "http://172.30.0.1:3128",
            extraPorts: [9201, 443, 8080],
          },
        },
      }),
    )!;
    const conf = renderSquidConf(cfg);
    // 各条 ACL 只跳过自己已内置的端口（443 已在 SSL_ports；443/8080 已在 Safe_ports）；
    // 追加的端口两条都进（CONNECT 隧道走 SSL_ports，明文 HTTP 走 Safe_ports）
    expect(conf).toContain("acl SSL_ports port 443 8080 9201\n");
    expect(conf).toContain("acl Safe_ports port 80 443 8080 3128 9201\n");
    // 乱序 + 重复输入 ⇒ 去重后升序追加
    const sorted = parseSelfHostConfig(
      JSON.stringify({
        ...raw,
        sandbox: {
          image: "i",
          egress: {
            mode: "proxy",
            proxyOrigin: "http://172.30.0.1:3128",
            extraPorts: [9201, 8443, 9201],
          },
        },
      }),
    )!;
    expect(renderSquidConf(sorted)).toContain("acl Safe_ports port 80 443 8080 3128 8443 9201\n");
  });
});

describe("ensureSquid", () => {
  function fakeClient(opts: {
    existing?: any;
    createStatus?: number[];
    // N3 drift tests need exec recording; existing cases leave it unset (never reached).
    // `| undefined` on the value: exactOptionalPropertyTypes forbids passing an explicitly
    // optional variable through an optional property.
    exec?:
      | ((id: string, argv: string[]) => { exitCode: number; stdout: string; stderr: string })
      | undefined;
  }) {
    const calls: string[] = [];
    const netArgs: { name: string; body?: Record<string, unknown> }[] = [];
    const createArgs: any[] = [];
    return {
      calls,
      netArgs,
      createArgs,
      client: {
        // R-P2-20: real signature gained the optional createBody; fake records net:${n} only.
        ensureNetwork: async (n: string, body?: Record<string, unknown>) => {
          calls.push(`net:${n}`);
          netArgs.push(body === undefined ? { name: n } : { name: n, body });
        },
        inspect: async () => opts.existing ?? null,
        start: async (id: string) => {
          calls.push(`start:${id}`);
        },
        createContainer: async (body: any, name: string) => {
          calls.push(`create:${name}:${body.Image}`);
          createArgs.push(body);
          const status = (opts.createStatus ?? [201])[
            calls.filter((c) => c.startsWith("create:")).length - 1
          ];
          if (status === 404) {
            const e = new Error("No such image") as Error & { status: number };
            e.status = 404;
            throw e;
          }
          return "squidid1";
        },
        pull: async (ref: string) => {
          calls.push(`pull:${ref}`);
        },
        exec: async (id: string, argv: string[]) => {
          calls.push(`exec:${id}:${JSON.stringify(argv)}`);
          // no handler ⇒ the reconfigure push "succeeds" (test 3 installs a failing one)
          return opts.exec ? opts.exec(id, argv) : { exitCode: 0, stdout: "", stderr: "" };
        },
      } as any,
    };
  }
  const cfg = parseSelfHostConfig(JSON.stringify(raw))!;
  const writeFile = async () => {};

  test("absent ⇒ ensure network, create with control-net + published hostPort + restart policy", async () => {
    const f = fakeClient({});
    const r = await ensureSquid(f.client, cfg, writeFile);
    expect(r.started).toBe(true);
    expect(f.calls).toContain("net:mosoo-control");
    expect(
      f.calls.some((c) =>
        c.startsWith(
          `create:${SQUID_CONTAINER_NAME}:ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029`,
        ),
      ),
    ).toBe(true);
  });
  test("R-P2-20/R-P2-39: control net ensureNetwork receives buildNetworkBody(mosoo-control)", async () => {
    const f = fakeClient({});
    await ensureSquid(f.client, cfg, writeFile);
    expect(f.netArgs[0]!.body).toEqual(buildNetworkBody("mosoo-control"));
    // R-P2-39: the control net must be routed — the squid container joins it
    // (NetworkMode=control) and an internal control net leaves squid without a route.
    expect((f.netArgs[0]!.body as Record<string, unknown>)["Internal"]).toBe(false);
  });
  // R-P2-45 live-proven layer 1 (CapDrop ALL alone ⇒ setgid "Operation not permitted" flood →
  // debug.cc:606 assertion SIGABRT) and layer 4 (squid 6.13 always starts the ICMP pinger —
  // pinger_options was removed in 6.x; without NET_RAW "Unable to open any ICMP sockets" kills
  // the master). CapAdd is the ONLY capability grant in the self-host stack.
  test("R-P2-45: create body CapDrop ALL + CapAdd SETUID/SETGID/CHOWN/NET_RAW", async () => {
    const f = fakeClient({});
    await ensureSquid(f.client, cfg, writeFile);
    const hostConfig = f.createArgs[0]!.HostConfig;
    expect(hostConfig.CapDrop).toEqual(["ALL"]);
    expect(hostConfig.CapAdd).toEqual(["SETUID", "SETGID", "CHOWN", "NET_RAW"]);
    // PortBindings keep the container-port key (what squid binds via http_port) and publish
    // the config hostPort; a stray container-side literal would break a custom hostPort stack.
    expect(hostConfig.PortBindings["3128/tcp"]).toEqual([
      { HostIp: "127.0.0.1", HostPort: "3128" },
    ]);
  });
  test("already running ⇒ no-op", async () => {
    const f = fakeClient({
      existing: { containerId: "x", running: true, state: "running", networks: {} },
    });
    const r = await ensureSquid(f.client, cfg, writeFile);
    expect(r.started).toBe(false);
    expect(f.calls.some((c) => c.startsWith("create:"))).toBe(false);
  });
  test("create 404 image ⇒ pull once then retry create", async () => {
    const f = fakeClient({ createStatus: [404, 201] });
    await ensureSquid(f.client, cfg, writeFile);
    expect(f.calls).toContain(
      "pull:ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029",
    );
    expect(f.calls.filter((c) => c.startsWith("create:")).length).toBe(2);
  });

  // R-P3-SQUIDCONF (final review N3): squid reads its bind-mounted conf only at boot — a
  // drifted conf must trigger `squid -k reconfigure` in-process, stay silent when unchanged,
  // and never die when the exec fails. Helpers inline per the existing fake-client pattern;
  // the fake writeFile mirrors bytes into `written` AND the real fs (ensureSquid reads the
  // previous bytes back from disk via existsSync/readFileSync, same path the launcher uses).
  describe("ensureSquid conf drift (N3)", () => {
    const runningClient = (
      exec?:
        | ((id: string, argv: string[]) => { exitCode: number; stdout: string; stderr: string })
        | undefined,
    ) =>
      fakeClient({
        existing: { containerId: "sq", running: true, state: "running", networks: {} },
        exec,
      });
    const confPath = `${cfg.stateDir}/sandbox/squid.conf`;
    const mapWriteFile =
      (written: Map<string, string>) => async (path: string, contents: string) => {
        written.set(path, contents);
        await Bun.write(path, contents);
      };
    // seed the previous on-disk bytes before the call under test (null ⇒ force a miss)
    const seedPrev = async (prev: string | null) => {
      if (prev === null) rmSync(confPath, { force: true });
      else await Bun.write(confPath, prev);
    };
    // M2 (fix round): the drift tests mirror bytes to the real fixture stateDir — always
    // tear the seeded conf down so an interrupted run can't couple disk state to the
    // pre-existing "already running ⇒ no-op" test on the next run.
    afterEach(() => {
      seedPrev(null);
    });

    test("reconfigures a running squid when the rendered conf changed", async () => {
      await seedPrev("# stale first render\n");
      const f = runningClient(); // exec unset ⇒ fake records the argv then succeeds (exit 0)
      const written = new Map<string, string>();
      const res = await ensureSquid(f.client, cfg, mapWriteFile(written));
      expect(res.confDrift).toBe(true);
      expect(res.reconfigured).toBe("ok");
      expect(res.started).toBe(false);
      expect(written.get(confPath)).toBe(renderSquidConf(cfg));
      const execs = f.calls
        .filter((c) => c.startsWith(`exec:${SQUID_CONTAINER_NAME}:`))
        .map((c) => JSON.parse(c.slice(`exec:${SQUID_CONTAINER_NAME}:`.length)) as string[]);
      expect(execs).toEqual([["squid", "-k", "reconfigure"]]);
    });
    test("skips the exec when the conf is unchanged", async () => {
      await seedPrev(renderSquidConf(cfg)); // on-disk bytes match this cfg's render exactly
      const f = runningClient();
      const written = new Map<string, string>();
      const res = await ensureSquid(f.client, cfg, mapWriteFile(written));
      expect(res.confDrift).toBe(false);
      expect(res.reconfigured).toBe("skipped");
      expect(res.started).toBe(false);
      expect(f.calls.filter((c) => c.startsWith("exec:"))).toEqual([]);
    });
    test("a failed reconfigure does not throw; it stays loud via confDrift+reconfigured=failed", async () => {
      await seedPrev("# stale first render\n");
      const f = runningClient(() => {
        throw new Error("EngineApiError: docker exec create failed: HTTP 500");
      });
      const written = new Map<string, string>();
      let res: Awaited<ReturnType<typeof ensureSquid>> | undefined;
      await expect(
        (async () => {
          res = await ensureSquid(f.client, cfg, mapWriteFile(written));
          return res;
        })(),
      ).resolves.toBeDefined();
      expect(res!.confDrift).toBe(true);
      expect(res!.reconfigured).toBe("failed");
      // the conf on disk still reflects the NEW render even though the push failed
      expect(written.get(confPath)).toBe(renderSquidConf(cfg));
      expect(f.calls.filter((c) => c.startsWith("exec:")).length).toBe(1);
    });
    test("a non-zero reconfigure exit ⇒ reconfigured=failed with the WARN, no throw", async () => {
      // I1 (fix round): the exitCode!==0 ternary arm — the throw test above only covers the
      // catch arm; brief Step-1's "exec 返回 exitCode 1" lands here.
      await seedPrev("# stale first render\n");
      const f = runningClient(() => ({ exitCode: 1, stdout: "", stderr: "" }));
      const written = new Map<string, string>();
      const spy = spyOn(console, "error").mockImplementation(() => {});
      let lines: string[] = [];
      let res: Awaited<ReturnType<typeof ensureSquid>> | undefined;
      try {
        res = await ensureSquid(f.client, cfg, mapWriteFile(written));
        // read the call log BEFORE mockRestore — restore clears mock.calls
        lines = spy.mock.calls.map((parts) => parts.map((part) => String(part)).join(" "));
      } finally {
        spy.mockRestore();
      }
      expect(res.confDrift).toBe(true);
      expect(res.reconfigured).toBe("failed");
      // the conf on disk still reflects the NEW render even though the push failed
      expect(written.get(confPath)).toBe(renderSquidConf(cfg));
      expect(f.calls.filter((c) => c.startsWith("exec:")).length).toBe(1);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("squid -k reconfigure");
      expect(lines[0]).toContain("OLD config");
    });
  });
});
