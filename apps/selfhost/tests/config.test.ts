import { describe, expect, test } from "bun:test";

import { parseSelfHostConfig, sidecarUrl, sidecarDbPath, workerVars } from "../src/config";

const base = {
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
  secrets: {
    betterAuthSecret: "a".repeat(32),
    runtimeActionTokenSecret: "b".repeat(32),
    vaultRootSecret: "c".repeat(32),
  },
};

describe("parseSelfHostConfig", () => {
  test("returns null without config", () => {
    expect(parseSelfHostConfig(undefined)).toBeNull();
    expect(parseSelfHostConfig("")).toBeNull();
  });
  test("accepts a JSON string and applies defaults", () => {
    const cfg = parseSelfHostConfig(JSON.stringify(base))!;
    expect(cfg.queue.deliveryEnabled).toBe(true);
    expect(sidecarUrl(cfg)).toBe("http://127.0.0.1:8790");
    expect(sidecarDbPath(cfg)).toBe("/tmp/ms/d1/mosoo.sqlite");
  });
  test("accepts an already-parsed object (workerd json binding)", () => {
    const cfg = parseSelfHostConfig({ ...base })!;
    expect(cfg.api.publicOrigin).toBe("http://127.0.0.1:8787");
  });
  test("explicit false still disables delivery", () => {
    const cfg = parseSelfHostConfig(
      JSON.stringify({ ...base, queue: { deliveryEnabled: false } }),
    )!;
    expect(cfg.queue.deliveryEnabled).toBe(false);
  });
  test("rejects short tokens", () => {
    expect(() => parseSelfHostConfig({ ...base, internalToken: "short" })).toThrow();
  });
});

describe("workerVars", () => {
  test("maps the CF [vars] set plus same-name secrets and the presign endpoint", () => {
    const cfg = parseSelfHostConfig(base)!;
    const { vars, jsonBindings } = workerVars(cfg);
    expect(vars["WEB_ORIGIN"]).toBe("http://127.0.0.1:8787");
    expect(vars["SANDBOX_FILE_BUCKET_LOCAL"]).toBe("true");
    expect(vars["CLOUDFLARE_ACCOUNT_ID"]).toBe("selfhost");
    expect(vars["BACKUP_BUCKET_ENDPOINT"]).toBe("http://127.0.0.1:9000");
    expect(vars["R2_ACCESS_KEY_ID"]).toBe("ak");
    expect(vars["BETTER_AUTH_SECRET"]).toBe("a".repeat(32));
    expect(JSON.parse(jsonBindings["MOSOO_SELFHOST_CONFIG"]!).objectStorage.endpoint).toBe(
      "http://127.0.0.1:9000",
    );
  });
});

describe("sandbox config block", () => {
  test("sandbox 块缺省 ⇒ undefined（Plan-1 形状不回归）", () => {
    const cfg = parseSelfHostConfig(JSON.stringify(base));
    expect(cfg!.sandbox).toBeUndefined();
    expect(cfg!.queue.leaseTimeoutMs).toBe(900_000);
  });
  test("完整 sandbox 块解析出全部默认值", () => {
    const cfg = parseSelfHostConfig(
      JSON.stringify({
        ...base,
        sandbox: { image: "mosoo-driver:plan2" },
      }),
    )!;
    expect(cfg.sandbox?.docker.endpoint).toBe("tcp://mosoo-docker-proxy:2375");
    expect(cfg.sandbox?.transport).toBe("direct");
    expect(cfg.sandbox?.isolation).toBe("hardened");
    expect(cfg.sandbox?.controlNetwork).toBe("mosoo-control");
    expect(cfg.sandbox?.sessionNetworkPrefix).toBe("mosoo-sbx-");
    expect(cfg.sandbox?.expectedDaemonVersion).toBe("0.12.9");
    expect(cfg.sandbox?.daemonPort).toBe(3000);
    expect(cfg.sandbox?.lifecycleBridge.port).toBe(8792);
    expect(cfg.sandbox?.instanceType.cpus).toBe(1);
    expect(cfg.sandbox?.instanceType.memoryMiB).toBe(2048);
    expect(cfg.sandbox?.instanceType.pidsLimit).toBe(512);
    expect(cfg.sandbox?.egress.mode).toBe("proxy");
  });
  test("proxy egress 必须给 proxyOrigin；egress none 合法", () => {
    expect(() =>
      parseSelfHostConfig(
        JSON.stringify({
          ...base,
          sandbox: { image: "i", egress: { mode: "proxy" } },
        }),
      ),
    ).toThrow();
    const cfg = parseSelfHostConfig(
      JSON.stringify({
        ...base,
        sandbox: { image: "i", egress: { mode: "none" } },
      }),
    )!;
    expect(cfg.sandbox?.egress.mode).toBe("none");
  });
  test("workerVars 注入 control origin 与 proxy vars（proxy 模式）", () => {
    const cfg = parseSelfHostConfig(
      JSON.stringify({
        ...base,
        sandbox: {
          image: "i",
          controlOrigin: "http://172.30.0.1:8787",
          egress: { mode: "proxy", proxyOrigin: "http://172.30.0.1:3128" },
        },
      }),
    )!;
    const vars = workerVars(cfg).vars;
    expect(vars["MOSOO_RUNTIME_CONTROL_ORIGIN"]).toBe("http://172.30.0.1:8787");
    expect(vars["MOSOO_RUNTIME_HTTP_PROXY"]).toBe("http://172.30.0.1:3128");
    expect(vars["MOSOO_RUNTIME_HTTPS_PROXY"]).toBe("http://172.30.0.1:3128");
    // Linux live evidence 2026-10-30: without the control-lane bypass the driver CONNECTs
    // controlOrigin through squid and the deny rules kill the run ("Connection error.").
    expect(vars["MOSOO_RUNTIME_NO_PROXY"]).toBe("172.30.0.1");
  });
  test("proxy 模式无 controlOrigin ⇒ NO_PROXY 取 publicOrigin 主机名", () => {
    const cfg = parseSelfHostConfig(
      JSON.stringify({
        ...base,
        sandbox: { image: "i", egress: { mode: "proxy", proxyOrigin: "http://172.30.0.1:3128" } },
      }),
    )!;
    expect(workerVars(cfg).vars["MOSOO_RUNTIME_NO_PROXY"]).toBe("127.0.0.1");
  });
  test("egress none ⇒ 不设 MOSOO_RUNTIME_NO_PROXY（业务默认旁路已覆盖 loopback）", () => {
    const cfg = parseSelfHostConfig(
      JSON.stringify({
        ...base,
        sandbox: {
          image: "i",
          controlOrigin: "http://172.30.0.1:8787",
          egress: { mode: "none" },
        },
      }),
    )!;
    expect(workerVars(cfg).vars["MOSOO_RUNTIME_NO_PROXY"]).toBeUndefined();
  });
  test("egress.extraPorts 默认空数组，接受非标端口，拒绝越界端口", () => {
    const d = parseSelfHostConfig(
      JSON.stringify({
        ...base,
        sandbox: { image: "i", egress: { mode: "proxy", proxyOrigin: "http://172.30.0.1:3128" } },
      }),
    )!;
    if (d.sandbox?.egress.mode === "proxy") {
      expect(d.sandbox.egress.extraPorts).toEqual([]);
    } else {
      throw new Error("expected proxy egress");
    }
    const w = parseSelfHostConfig(
      JSON.stringify({
        ...base,
        sandbox: {
          image: "i",
          egress: {
            mode: "proxy",
            proxyOrigin: "http://172.30.0.1:3128",
            extraPorts: [9201, 8443],
          },
        },
      }),
    )!;
    if (w.sandbox?.egress.mode === "proxy") {
      expect(w.sandbox.egress.extraPorts).toEqual([9201, 8443]);
    } else {
      throw new Error("expected proxy egress");
    }
    expect(() =>
      parseSelfHostConfig({
        ...base,
        sandbox: {
          image: "i",
          egress: {
            mode: "proxy",
            proxyOrigin: "http://172.30.0.1:3128",
            extraPorts: [70000],
          },
        },
      }),
    ).toThrow();
  });
  test("R-P3-SOCK: docker endpoint defaults to the socket-proxy URI and admits both forms", () => {
    const defaulted = parseSelfHostConfig({ ...base, sandbox: { image: "i" } });
    expect(defaulted?.sandbox?.docker?.endpoint).toBe("tcp://mosoo-docker-proxy:2375");
    const socket = parseSelfHostConfig({
      ...base,
      sandbox: { image: "i", docker: { endpoint: "/var/run/docker.sock" } },
    });
    expect(socket?.sandbox?.docker?.endpoint).toBe("/var/run/docker.sock");
    expect(
      parseSelfHostConfig({ ...base, sandbox: { image: "i", docker: { endpoint: "nonsense" } } }),
    ).toBeNull();
  });
  test("R-P2-43: the squid default is the digest pinned in the compose lane", () => {
    const cfg = parseSelfHostConfig({
      ...base,
      sandbox: { image: "i" },
    });
    const egress = cfg?.sandbox?.egress;
    expect(egress?.mode).toBe("proxy");
    if (egress?.mode === "proxy") {
      expect(egress.image).toBe(
        "ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029",
      );
    }
  });
  test("session pool defaults and validation", () => {
    const cfg = parseSelfHostConfig({ ...base, sandbox: { image: "i" } })!;
    expect(cfg.sandbox!.sessionNetworkPool).toBe("172.16.0.0/12");
    expect(cfg.sandbox!.hostGuardCidrs).toEqual([]);
    expect(() =>
      parseSelfHostConfig({
        ...base,
        sandbox: { image: "i", sessionNetworkPool: "172.16.0.0/25" },
      }),
    ).toThrow(/sessionNetworkPool/);
    expect(() =>
      parseSelfHostConfig({ ...base, sandbox: { image: "i", hostGuardCidrs: ["172.16.5.0/40"] } }),
    ).toThrow(/hostGuardCidrs/);
  });
  test("egress enforce defaults false in proxy mode", () => {
    const cfg = parseSelfHostConfig({ ...base, sandbox: { image: "i" } })!;
    expect(cfg.sandbox!.egress.mode === "proxy" && cfg.sandbox!.egress.enforce).toBe(false);
  });
});

describe("auth dev-backdoor knob (MOSOO_DEV_BACKDOOR)", () => {
  test("default false ⇒ workerVars omits MOSOO_DEV_BACKDOOR", () => {
    const cfg = parseSelfHostConfig(JSON.stringify(base))!;
    expect(cfg.auth.devBackdoor).toBe(false);
    expect(workerVars(cfg).vars["MOSOO_DEV_BACKDOOR"]).toBeUndefined();
  });
  test('true ⇒ workerVars injects MOSOO_DEV_BACKDOOR="true"', () => {
    const cfg = parseSelfHostConfig(JSON.stringify({ ...base, auth: { devBackdoor: true } }))!;
    expect(cfg.auth.devBackdoor).toBe(true);
    expect(workerVars(cfg).vars["MOSOO_DEV_BACKDOOR"]).toBe("true");
  });
});

describe("vendor probe relaxed knob (MOSOO_VENDOR_PROBE_RELAXED)", () => {
  test("default false ⇒ workerVars omits MOSOO_VENDOR_PROBE_RELAXED", () => {
    const cfg = parseSelfHostConfig(JSON.stringify(base))!;
    expect(cfg.vendorProbeRelaxed).toBe(false);
    expect(workerVars(cfg).vars["MOSOO_VENDOR_PROBE_RELAXED"]).toBeUndefined();
  });
  test('true ⇒ workerVars injects MOSOO_VENDOR_PROBE_RELAXED="true"', () => {
    const cfg = parseSelfHostConfig(JSON.stringify({ ...base, vendorProbeRelaxed: true }))!;
    expect(cfg.vendorProbeRelaxed).toBe(true);
    expect(workerVars(cfg).vars["MOSOO_VENDOR_PROBE_RELAXED"]).toBe("true");
  });
});

describe("email smtp timeout (M11-1)", () => {
  const smtpBase = { provider: "smtp", host: "smtp.example.com" };
  test("timeoutMs defaults to 15_000", () => {
    const cfg = parseSelfHostConfig({ ...base, email: smtpBase })!;
    expect(cfg.email.provider).toBe("smtp");
    if (cfg.email.provider === "smtp") {
      expect(cfg.email.timeoutMs).toBe(15_000);
    }
  });
  test("explicit timeoutMs is honored; non-positive rejected", () => {
    const explicit = parseSelfHostConfig({ ...base, email: { ...smtpBase, timeoutMs: 2_500 } })!;
    if (explicit.email.provider === "smtp") {
      expect(explicit.email.timeoutMs).toBe(2_500);
    }
    expect(() => parseSelfHostConfig({ ...base, email: { ...smtpBase, timeoutMs: 0 } })).toThrow();
    expect(() => parseSelfHostConfig({ ...base, email: { ...smtpBase, timeoutMs: -5 } })).toThrow();
    expect(() =>
      parseSelfHostConfig({ ...base, email: { ...smtpBase, timeoutMs: 1.5 } }),
    ).toThrow();
  });
});
