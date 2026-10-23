import { describe, expect, test } from "bun:test";

import { parseSelfHostConfig } from "../src/config";
import {
  buildNetworkBody,
  SANDBOX_ID_LABEL,
  SANDBOX_MANAGED_LABEL,
} from "../src/sandbox/create-spec";
import { DockerClient, EngineApiError } from "../src/sandbox/docker-client";

// ---- in-proc fake Docker Engine over TCP (Bun.serve, port 0) ----

// `bytes` records the raw request body (archive-API tar bodies are binary; `body` stays the
// UTF-8 decode used by all JSON assertions — Task 4 semantics unchanged). R-P2-34:
// `contentType` carries the request content-type so the fake engine can enforce the real
// moby exec-start rule.
type Recorded = {
  method: string;
  path: string;
  query: string;
  contentType: string | null;
  body: string | null;
  bytes: Uint8Array<ArrayBuffer> | null;
};
type Reply = {
  status?: number;
  json?: unknown;
  text?: string;
  bytes?: Uint8Array<ArrayBuffer>;
  headers?: Record<string, string>;
};
type Handler = (rec: Recorded) => Reply;

/** default /_ping + /version pair (cfg apiVersion v1.43, server 1.43), other paths to `over`. */
function engine(over: (rec: Recorded) => Reply | undefined): Handler {
  // R-P2-36: per-container archive store fed by PUT .../archive (raw tar replayed on a
  // matching GET ?path=), like a real engine extracting then re-tarring a file. `over` still
  // wins whenever it replies, so existing putFile tests keep their explicit 204 handlers.
  const archiveStore = new Map<string, Uint8Array<ArrayBuffer>>();
  const archiveContainer = (rec: Recorded): string | null => {
    const match = /^\/v\d+\.\d+\/containers\/([^/]+)\/archive$/.exec(rec.path);
    return match === null ? null : match[1]!;
  };
  return (rec) => {
    // Engine replies plain "OK" to /_ping — never JSON (controller ruling).
    if (rec.path === "/_ping") return { text: "OK", headers: { "content-type": "text/plain" } };
    if (rec.path === "/version") return { json: { ApiVersion: "1.43", ServerVersion: "27.4.1" } };
    // R-P2-34 regression gate: a real moby engine accepts an exec-start body ONLY as
    // application/json (hijacked octet streams being the one exception fetch cannot do —
    // task-14-live-run.log killed 14 of 16 live cases on exactly this 400). Any non-JSON
    // content-type here means the superseded R-P2-19 shape crept back into the client.
    if (rec.method === "POST" && /^\/v\d+\.\d+\/exec\/[^/]+\/start$/.test(rec.path)) {
      const ct = rec.contentType;
      if (ct !== null && ct !== "application/json") {
        return {
          status: 400,
          json: { message: `unsupported Content-Type header (${ct}): must be 'application/json'` },
        };
      }
    }
    const containerId = archiveContainer(rec);
    if (containerId !== null && rec.method === "PUT" && rec.bytes !== null) {
      const dir = new URLSearchParams(rec.query).get("path") ?? "";
      for (const entry of decodeTar(rec.bytes)) {
        archiveStore.set(`${dir}/${entry.name}`, rec.bytes); // record the raw tar for replay
      }
      return over(rec) ?? { status: 204 };
    }
    if (containerId !== null && rec.method === "GET") {
      const stored = archiveStore.get(new URLSearchParams(rec.query).get("path") ?? "");
      return (
        over(rec) ??
        (stored === undefined
          ? // real engine: GET archive on a missing path answers 404 with a JSON message
            { status: 404, json: { message: `Error: No such file or directory: ${rec.query}` } }
          : { bytes: stored, headers: { "content-type": "application/x-tar" } })
      );
    }
    return over(rec) ?? { status: 500, text: `fake-unhandled ${rec.method} ${rec.path}` };
  };
}

async function withEngine(
  handler: Handler,
  fn: (client: DockerClient, calls: () => Recorded[], base: string) => Promise<void>,
): Promise<void> {
  const calls: Recorded[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const bytes = req.body === null ? null : new Uint8Array<ArrayBuffer>(await req.arrayBuffer());
      const body = bytes === null ? null : new TextDecoder().decode(bytes);
      const rec: Recorded = {
        method: req.method,
        path: url.pathname,
        query: url.search.replace(/^\?/, ""),
        contentType: req.headers.get("content-type"),
        body,
        bytes,
      };
      calls.push(rec);
      const reply = handler(rec);
      const headers: Record<string, string> = { ...reply.headers };
      let out: BodyInit;
      if (reply.bytes !== undefined) {
        out = reply.bytes;
        headers["content-type"] ??= "application/octet-stream";
      } else if (reply.json !== undefined) {
        out = JSON.stringify(reply.json);
        headers["content-type"] ??= "application/json";
      } else {
        out = reply.text ?? "";
        headers["content-type"] ??= "text/plain";
      }
      const nullBody = reply.status === 204 || reply.status === 304;
      return new Response(nullBody ? null : out, { status: reply.status ?? 200, headers });
    },
  });
  try {
    const client = new DockerClient({
      endpoint: `tcp://127.0.0.1:${server.port}`,
      apiVersion: "v1.43",
    });
    await fn(client, () => [...calls], `http://127.0.0.1:${server.port}`);
  } finally {
    await server.stop(true);
  }
}

/** Docker stream-multiplexing frame: [type, 0,0,0, size BE32, payload...]. */
function frame(type: 1 | 2, payload: string): number[] {
  const data = [...new TextEncoder().encode(payload)];
  const n = data.length;
  return [type, 0, 0, 0, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff, ...data];
}

// R-P2-34: minimal ustar reader for putFile assertions — deliberately test-local (no repo
// helper), walking 512-byte header blocks and stopping at the first all-zero end-of-archive
// block, so "exactly one entry" is a real assertion about the archive terminator.
type TarEntry = {
  name: string;
  mode: number;
  size: number;
  typeflag: string;
  checksumValid: boolean;
  contents: string;
};

function decodeTar(buf: Uint8Array): TarEntry[] {
  const dec = new TextDecoder();
  const field = (block: Uint8Array, start: number, len: number) =>
    dec
      .decode(block.subarray(start, start + len))
      .split("\0")[0]!
      .trim();
  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + 512 <= buf.byteLength) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break; // end-of-archive
    const size = Number.parseInt(field(header, 124, 12), 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    const dataStart = offset + 512;
    entries.push({
      name: field(header, 0, 100),
      mode: Number.parseInt(field(header, 100, 8), 8),
      size,
      typeflag: String.fromCharCode(header[156]!),
      checksumValid: Number.parseInt(field(header, 148, 8), 8) === sum,
      contents: dec.decode(buf.subarray(dataStart, dataStart + size)),
    });
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

// R-P2-36: test-side ustar single-entry builder (mirrors docker-client buildTar WITHOUT the
// zero trailer) for crafting engine GET-archive replies the client reader must reject —
// multi-entry and malformed-size archives cannot come from the client's own putFileBytes.
function tarEntryBytes(name: string, contents: Uint8Array): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const padded = Math.ceil(contents.length / 512) * 512;
  const out = new Uint8Array(512 + padded);
  const header = out.subarray(0, 512);
  header.set(enc.encode(name), 0);
  const octal = (value: number, width: number) => value.toString(8).padStart(width, "0");
  header.set(enc.encode(`${octal(0o644, 7)}\0`), 100);
  header.set(enc.encode(`${octal(0, 7)}\0`), 108);
  header.set(enc.encode(`${octal(0, 7)}\0`), 116);
  header.set(enc.encode(`${octal(contents.length, 11)}\0`), 124);
  header.set(enc.encode(`${octal(0, 11)}\0`), 136);
  header.set(enc.encode("        "), 148);
  header[156] = 0x30;
  header.set(enc.encode("ustar\0"), 257);
  header.set(enc.encode("00"), 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.set(enc.encode(`${octal(sum, 6)}\0 `), 148);
  out.set(contents, 512);
  return out;
}

describe("version negotiation (R-P2-16)", () => {
  test("ping(): GET /_ping precedes GET /version, later requests carry the prefix", async () => {
    await withEngine(
      engine((rec) => (rec.path === "/v1.43/networks" ? { json: [] } : undefined)),
      async (client, calls) => {
        const p = await client.ping();
        expect(p.apiVersion).toBe("v1.43");
        expect(client.serverVersion).toBe("27.4.1");
        expect(calls().map((c) => `${c.method} ${c.path}`)).toEqual(["GET /_ping", "GET /version"]);
        await client.listNetworkNames();
        expect(calls()[2]!.path).toBe("/v1.43/networks");
      },
    );
  });

  test("lazy: methods without a prior ping() still negotiate first", async () => {
    await withEngine(
      engine((rec) => (rec.path === "/v1.43/networks" ? { json: [{ Name: "n1" }] } : undefined)),
      async (client, calls) => {
        expect(await client.listNetworkNames()).toEqual(["n1"]);
        expect(calls().map((c) => c.path)).toEqual(["/_ping", "/version", "/v1.43/networks"]);
      },
    );
  });

  test("server newer than cfg → downgrade to cfg (v1.43)", async () => {
    await withEngine(
      (rec) => {
        if (rec.path === "/_ping") return { text: "OK" };
        if (rec.path === "/version")
          return { json: { ApiVersion: "1.51", ServerVersion: "28.0.0" } };
        if (rec.path === "/v1.43/networks") return { json: [] };
        return { status: 500, text: `unexpected ${rec.path}` };
      },
      async (client, calls) => {
        const p = await client.ping();
        expect(p.apiVersion).toBe("v1.43");
        await client.listNetworkNames();
        expect(calls()[2]!.path).toBe("/v1.43/networks");
      },
    );
  });

  test("server older than cfg → downgrade to server (1.42)", async () => {
    await withEngine(
      (rec) => {
        if (rec.path === "/_ping") return { text: "OK" };
        if (rec.path === "/version")
          return { json: { ApiVersion: "1.42", ServerVersion: "26.1.4" } };
        if (rec.path === "/v1.42/networks") return { json: [] };
        return { status: 500, text: `unexpected ${rec.path}` };
      },
      async (client, calls) => {
        const p = await client.ping();
        expect(p.apiVersion).toBe("v1.42");
        await client.listNetworkNames();
        expect(calls()[2]!.path).toBe("/v1.42/networks");
      },
    );
  });

  test("server missing ApiVersion → fall back to cfg.apiVersion", async () => {
    await withEngine(
      (rec) => {
        if (rec.path === "/_ping") return { text: "OK" };
        if (rec.path === "/version") return { json: { ServerVersion: "24.0.0" } };
        if (rec.path === "/v1.43/networks") return { json: [] };
        return { status: 500, text: `unexpected ${rec.path}` };
      },
      async (client, calls) => {
        const p = await client.ping();
        expect(p.apiVersion).toBe("v1.43");
        await client.listNetworkNames();
        expect(calls()[2]!.path).toBe("/v1.43/networks");
      },
    );
  });
});

describe("networks", () => {
  test("ensureNetwork: GET /networks/x 404 → POST /networks/create", async () => {
    await withEngine(
      engine((rec) => {
        if (rec.path === "/v1.43/networks/x")
          return { status: 404, json: { message: "not found" } };
        if (rec.path === "/v1.43/networks/create") return { json: { Id: "netid", Warning: "" } };
        return undefined;
      }),
      async (client, calls) => {
        await client.ensureNetwork("x");
        const after = calls().slice(2);
        expect(after.map((c) => `${c.method} ${c.path}`)).toEqual([
          "GET /v1.43/networks/x",
          "POST /v1.43/networks/create",
        ]);
        const created = JSON.parse(after[1]!.body!) as Record<string, unknown>;
        expect(created["Name"]).toBe("x");
        expect(created["Driver"]).toBe("bridge");
      },
    );
  });

  test("ensureNetwork: existing network (GET 200) → no create", async () => {
    await withEngine(
      engine((rec) => (rec.path === "/v1.43/networks/ok" ? { json: { Name: "ok" } } : undefined)),
      async (client, calls) => {
        await client.ensureNetwork("ok");
        expect(calls().map((c) => c.path)).toEqual(["/_ping", "/version", "/v1.43/networks/ok"]);
      },
    );
  });

  test("ensureNetwork (R-P2-20): createBody passed → POST /networks/create receives it verbatim", async () => {
    const body = buildNetworkBody("mosoo-sbx-01A");
    await withEngine(
      engine((rec) => {
        if (rec.path === "/v1.43/networks/mosoo-sbx-01A")
          return { status: 404, json: { message: "not found" } };
        if (rec.path === "/v1.43/networks/create") return { json: { Id: "netid", Warning: "" } };
        return undefined;
      }),
      async (client, calls) => {
        await client.ensureNetwork("mosoo-sbx-01A", body);
        const created = calls()[3]!;
        expect(created.method).toBe("POST");
        expect(created.path).toBe("/v1.43/networks/create");
        expect(created.body).toBe(JSON.stringify(body));
        const parsed = JSON.parse(created.body!) as Record<string, unknown>;
        // R-P2-39: mosoo-owned bridges are routed (Internal:false); ICC stays off.
        expect(parsed["Internal"]).toBe(false);
        expect(
          (parsed["Options"] as Record<string, string>)["com.docker.network.bridge.enable_icc"],
        ).toBe("false");
      },
    );
  });

  test("ensureNetwork (R-P2-20): absent createBody keeps the plain {Name, Driver} shape (back-compat)", async () => {
    await withEngine(
      engine((rec) => {
        if (rec.path === "/v1.43/networks/x")
          return { status: 404, json: { message: "not found" } };
        if (rec.path === "/v1.43/networks/create") return { json: { Id: "netid", Warning: "" } };
        return undefined;
      }),
      async (client, calls) => {
        await client.ensureNetwork("x", undefined);
        expect(JSON.parse(calls()[3]!.body!)).toEqual({ Name: "x", Driver: "bridge" });
      },
    );
  });

  test("non-2xx errors (R-P2-21) throw EngineApiError carrying the numeric HTTP status", async () => {
    await withEngine(
      engine((rec) => (rec.path === "/v1.43/networks" ? { status: 500, text: "boom" } : undefined)),
      async (client) => {
        const err = await client.listNetworkNames().then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(EngineApiError);
        expect((err as EngineApiError).status).toBe(500);
        expect((err as Error).message).toContain("HTTP 500");
      },
    );
  });

  test("lifecycle 404 (R-P2-21) also surfaces EngineApiError.status for caller-side branching", async () => {
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/containers/ghost"
          ? { status: 404, json: { message: "no such container" } }
          : undefined,
      ),
      async (client) => {
        const err = await client.remove("ghost").then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(EngineApiError);
        expect((err as EngineApiError).status).toBe(404);
      },
    );
  });

  test("removeNetwork: 404 swallowed", async () => {
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/networks/gone"
          ? { status: 404, json: { message: "not found" } }
          : undefined,
      ),
      async (client) => {
        await client.removeNetwork("gone"); // must resolve, not throw
      },
    );
  });

  test("removeNetwork: non-404 error throws", async () => {
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/networks/busy" ? { status: 500, text: "network is busy" } : undefined,
      ),
      async (client) => {
        await expect(client.removeNetwork("busy")).rejects.toThrow(/500/);
      },
    );
  });

  test("listNetworkNames: GET /networks maps .Name entries", async () => {
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/networks"
          ? { json: [{ Name: "bridge" }, { Name: "mosoo-control" }, { Name: "host" }] }
          : undefined,
      ),
      async (client) => {
        expect(await client.listNetworkNames()).toEqual(["bridge", "mosoo-control", "host"]);
      },
    );
  });

  test("listNetworkAttachments: GET /networks/{name} maps Object.keys(.Containers)", async () => {
    await withEngine(
      engine((rec) => {
        if (rec.path === "/v1.43/networks/mosoo-control") {
          return {
            json: { Name: "mosoo-control", Containers: { c1: { Name: "a" }, c2: { Name: "b" } } },
          };
        }
        if (rec.path === "/v1.43/networks/empty") return { json: { Name: "empty" } };
        return undefined;
      }),
      async (client) => {
        expect(await client.listNetworkAttachments("mosoo-control")).toEqual(["c1", "c2"]);
        expect(await client.listNetworkAttachments("empty")).toEqual([]);
      },
    );
  });

  test("connect/disconnect: POST /networks/{net}/(dis)connect {Container}", async () => {
    await withEngine(
      engine((rec) => {
        if (
          rec.path === "/v1.43/networks/net1/connect" ||
          rec.path === "/v1.43/networks/net1/disconnect"
        ) {
          return { status: 200, json: {} };
        }
        return undefined;
      }),
      async (client, calls) => {
        await client.connectNetwork("c1", "net1");
        await client.disconnectNetwork("c1", "net1");
        const after = calls().slice(2);
        expect(after.map((c) => `${c.method} ${c.path}`)).toEqual([
          "POST /v1.43/networks/net1/connect",
          "POST /v1.43/networks/net1/disconnect",
        ]);
        expect(JSON.parse(after[0]!.body!)).toEqual({ Container: "c1" });
        expect(JSON.parse(after[1]!.body!)).toEqual({ Container: "c1" });
      },
    );
  });
});

describe("containers", () => {
  test("createContainer: POST /containers/create?name=n, body verbatim, returns Id", async () => {
    const body = { Image: "mosoo-driver:plan2", Labels: { [SANDBOX_MANAGED_LABEL]: "true" } };
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/containers/create"
          ? { status: 201, json: { Id: "abc123", Warnings: [] } }
          : undefined,
      ),
      async (client, calls) => {
        expect(await client.createContainer(body, "n")).toBe("abc123");
        const after = calls().slice(2);
        expect(after[0]!.method).toBe("POST");
        expect(after[0]!.path).toBe("/v1.43/containers/create");
        expect(after[0]!.query).toBe("name=n");
        expect(after[0]!.body).toBe(JSON.stringify(body));
      },
    );
  });

  test("inspect: 404 → null", async () => {
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/containers/ghost/json"
          ? { status: 404, json: { message: "not found" } }
          : undefined,
      ),
      async (client) => {
        expect(await client.inspect("ghost")).toBeNull();
      },
    );
  });

  test("inspect: maps State.Status/Running and NetworkSettings.Networks[*].IPAddress", async () => {
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/containers/deadbeef/json"
          ? {
              json: {
                Id: "deadbeef",
                State: { Status: "running", Running: true },
                NetworkSettings: {
                  Networks: {
                    "mosoo-sbx-01A": { IPAddress: "172.28.0.5", EndpointID: "e1" },
                    mosoo_control: { IPAddress: "172.29.0.9" },
                  },
                },
              },
            }
          : undefined,
      ),
      async (client) => {
        expect(await client.inspect("deadbeef")).toEqual({
          containerId: "deadbeef",
          state: "running",
          running: true,
          networks: {
            "mosoo-sbx-01A": { ipAddress: "172.28.0.5" },
            mosoo_control: { ipAddress: "172.29.0.9" },
          },
        });
      },
    );
  });

  test("start/stop/kill/remove hit the right endpoints", async () => {
    await withEngine(
      engine((rec) => {
        if (rec.path === "/v1.43/containers/c1" || rec.path.startsWith("/v1.43/containers/c1/")) {
          return { status: 204 };
        }
        return undefined;
      }),
      async (client, calls) => {
        await client.start("c1");
        await client.stop("c1");
        await client.kill("c1", "SIGTERM");
        await client.kill("c1");
        await client.remove("c1");
        const after = calls().slice(2);
        expect(after.map((c) => `${c.method} ${c.path}${c.query ? `?${c.query}` : ""}`)).toEqual([
          "POST /v1.43/containers/c1/start",
          "POST /v1.43/containers/c1/stop",
          "POST /v1.43/containers/c1/kill?signal=SIGTERM",
          "POST /v1.43/containers/c1/kill",
          "DELETE /v1.43/containers/c1",
        ]);
      },
    );
  });

  // R-P2-22: force channel for the teardown path (running container would 409 without it).
  test("remove (R-P2-22): opts.force → DELETE with ?force=true; absent opts keeps plain DELETE", async () => {
    await withEngine(
      engine((rec) => (rec.path === "/v1.43/containers/c1" ? { status: 204 } : undefined)),
      async (client, calls) => {
        await client.remove("c1");
        await client.remove("c1", { force: true });
        await client.remove("c1", { force: false });
        const after = calls().slice(2);
        expect(after.map((c) => `${c.method} ${c.path}${c.query ? `?${c.query}` : ""}`)).toEqual([
          "DELETE /v1.43/containers/c1",
          "DELETE /v1.43/containers/c1?force=true",
          "DELETE /v1.43/containers/c1",
        ]);
      },
    );
  });

  test("listManaged: GET /containers/json?all=true&filters=<enc>, managed-label only + map", async () => {
    const expectedFilters = JSON.stringify({ label: [`${SANDBOX_MANAGED_LABEL}=true`] });
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/containers/json"
          ? {
              json: [
                {
                  Id: "c1",
                  Labels: { [SANDBOX_MANAGED_LABEL]: "true", [SANDBOX_ID_LABEL]: "S1" },
                  State: "running",
                },
                {
                  Id: "c2",
                  Labels: { [SANDBOX_MANAGED_LABEL]: "true", [SANDBOX_ID_LABEL]: "S2" },
                  State: "exited",
                },
              ],
            }
          : undefined,
      ),
      async (client, calls) => {
        const list = await client.listManaged();
        expect(list).toEqual([
          { containerId: "c1", sandboxId: "S1", state: "running" },
          { containerId: "c2", sandboxId: "S2", state: "exited" },
        ]);
        expect(calls()[2]!.query).toBe(`all=true&filters=${encodeURIComponent(expectedFilters)}`);
      },
    );
  });

  test("listManaged(sandboxId): adds mosoo.sandbox-id label filter", async () => {
    const expectedFilters = JSON.stringify({
      label: [`${SANDBOX_MANAGED_LABEL}=true`, `${SANDBOX_ID_LABEL}=S1`],
    });
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/containers/json"
          ? {
              json: [
                {
                  Id: "c1",
                  Labels: { [SANDBOX_MANAGED_LABEL]: "true", [SANDBOX_ID_LABEL]: "S1" },
                  State: "running",
                },
              ],
            }
          : undefined,
      ),
      async (client, calls) => {
        expect(await client.listManaged("S1")).toEqual([
          { containerId: "c1", sandboxId: "S1", state: "running" },
        ]);
        expect(calls()[2]!.query).toBe(`all=true&filters=${encodeURIComponent(expectedFilters)}`);
      },
    );
  });
});

describe("pull (Task 6)", () => {
  test('pull("ubuntu/squid:6.13") ⇒ POST /images/create with encoded fromImage+tag, streamed 200 drained to completion', async () => {
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/images/create"
          ? { text: '{"status":"Pulling fs from registry"}\n{"status":"Download complete"}\n' }
          : undefined,
      ),
      async (client, calls) => {
        await client.pull("ubuntu/squid:6.13");
        const after = calls().slice(2);
        expect(after.length).toBe(1);
        expect(after[0]!.method).toBe("POST");
        expect(after[0]!.path).toBe("/v1.43/images/create");
        // two params, both URL-encoded (controller ruling): slash in fromImage is %2F, tag separate.
        expect(after[0]!.query).toBe("fromImage=ubuntu%2Fsquid&tag=6.13");
      },
    );
  });

  test("ref split (brief rule: tag = last ':' after the last '/'; missing ⇒ latest)", async () => {
    await withEngine(
      engine((rec) => (rec.path === "/v1.43/images/create" ? { text: "{}\n" } : undefined)),
      async (client, calls) => {
        await client.pull("mosoo-driver:plan2");
        await client.pull("alpine");
        await client.pull("registry:5000/foo/bar"); // port colon precedes the slash ⇒ no tag
        const queries = calls()
          .slice(2)
          .map((c) => c.query);
        expect(queries).toEqual([
          "fromImage=mosoo-driver&tag=plan2",
          "fromImage=alpine&tag=latest",
          "fromImage=registry%3A5000%2Ffoo%2Fbar&tag=latest",
        ]);
      },
    );
  });

  test("pull non-2xx ⇒ EngineApiError with numeric status (R-P2-21), before successful drain", async () => {
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/images/create"
          ? { status: 404, json: { message: "pull access denied" } }
          : undefined,
      ),
      async (client) => {
        const err = await client.pull("nope/ghost:nope").then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(EngineApiError);
        expect((err as EngineApiError).status).toBe(404);
        expect((err as Error).message).toContain("HTTP 404");
      },
    );
  });
});

describe("inspectImage (Task 12 doctor leg)", () => {
  test("200 → true, 404 → false; path keeps ':' raw, slashes → %2F, method GET (HEAD false-negatives on field engines — live incident 2026-10-30)", async () => {
    await withEngine(
      engine((rec) => {
        if (rec.path === "/v1.43/images/mosoo-driver:plan2/json") return { status: 200 };
        if (rec.path === "/v1.43/images/ubuntu%2Fsquid:6.13/json") {
          return { status: 404, json: { message: "no such image" } };
        }
        return undefined;
      }),
      async (client, calls) => {
        expect(await client.inspectImage("mosoo-driver:plan2")).toBe(true);
        expect(await client.inspectImage("ubuntu/squid:6.13")).toBe(false);
        const after = calls().slice(2);
        expect(after.map((c) => `${c.method} ${c.path}`)).toEqual([
          "GET /v1.43/images/mosoo-driver:plan2/json",
          "GET /v1.43/images/ubuntu%2Fsquid:6.13/json",
        ]);
      },
    );
  });

  test("non-2xx ⇒ EngineApiError with numeric status (R-P2-21)", async () => {
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/images/x/json" ? { status: 500, text: "daemon boom" } : undefined,
      ),
      async (client) => {
        const err = await client.inspectImage("x").then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(EngineApiError);
        expect((err as EngineApiError).status).toBe(500);
      },
    );
  });
});

describe("exec (R-P2-17 plain JSON start; R-P2-34: no exec stdin — bodies spool via putFile)", () => {
  test("exec: create → start → demux frames → inspect exit code", async () => {
    const bytes = Uint8Array.from([
      ...frame(1, "out-A"),
      ...frame(2, "err-B"),
      ...frame(1, "out-C"),
    ]);
    await withEngine(
      engine((rec) => {
        if (rec.path === "/v1.43/containers/c1/exec") return { status: 201, json: { Id: "ex1" } };
        if (rec.path === "/v1.43/exec/ex1/start") return { bytes };
        if (rec.path === "/v1.43/exec/ex1/json") return { json: { ExitCode: 3, Running: false } };
        return undefined;
      }),
      async (client, calls) => {
        const res = await client.exec("c1", ["true"]);
        expect(res).toEqual({ exitCode: 3, stdout: "out-Aout-C", stderr: "err-B" });
        const after = calls().slice(2);
        expect(after.map((c) => `${c.method} ${c.path}`)).toEqual([
          "POST /v1.43/containers/c1/exec",
          "POST /v1.43/exec/ex1/start",
          "GET /v1.43/exec/ex1/json",
        ]);
        expect(JSON.parse(after[0]!.body!)).toEqual({
          AttachStdout: true,
          AttachStderr: true,
          AttachStdin: false,
          Cmd: ["true"],
        });
        expect(JSON.parse(after[1]!.body!)).toEqual({ Detach: false, Tty: false });
        // the proven-live start shape passes the fake's R-P2-34 content-type gate
        expect(after[1]!.contentType).toBe("application/json");
      },
    );
  });

  // R-P2-34 regression gate against the drift that made R-P2-19 falsely green: the fake
  // enforces the exact moby rule from task-14-live-run.log. Raw fetch isolates the rule
  // (client params unused); the JSON leg mirrors what DockerClient.exec actually sends.
  test("exec-start content-type gate: fake engine 400s non-JSON start bodies like the real engine", async () => {
    await withEngine(
      engine((rec) =>
        rec.method === "POST" && rec.path === "/v1.43/exec/ex1/start"
          ? { bytes: Uint8Array.from(frame(1, "never-reached-via-raw-leg")) }
          : undefined,
      ),
      async (_client, _calls, base) => {
        const bad = await fetch(`${base}/v1.43/exec/ex1/start`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: Uint8Array.from(frame(1, "hello")),
        });
        expect(bad.status).toBe(400);
        const data = (await bad.json()) as { message: string };
        expect(data.message).toBe(
          "unsupported Content-Type header (application/octet-stream): must be 'application/json'",
        );
        const good = await fetch(`${base}/v1.43/exec/ex1/start`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ Detach: false, Tty: false }),
        });
        expect(good.status).toBe(200);
      },
    );
  });
});

describe("putFile (R-P2-34: container archive API body spool)", () => {
  const spoolName = "mosoo-stdin-3fb6e42a-9a2f-4d1e-8b3c-51f1e0d2a4b7";

  test("PUT /containers/{id}/archive?path=%2Ftmp with application/x-tar; tar decodes to one valid 644 entry", async () => {
    const contents = '{"command":"ls é"}'; // multibyte — size must be the UTF-8 byte length
    await withEngine(
      engine((rec) =>
        rec.method === "PUT" && rec.path === "/v1.43/containers/c1/archive"
          ? { status: 204 }
          : undefined,
      ),
      async (client, calls) => {
        await client.putFile("c1", "/tmp", spoolName, contents);
        const after = calls().slice(2);
        expect(after.length).toBe(1);
        expect(after[0]!.method).toBe("PUT");
        expect(after[0]!.path).toBe("/v1.43/containers/c1/archive");
        expect(after[0]!.query).toBe("path=%2Ftmp");
        expect(after[0]!.contentType).toBe("application/x-tar");
        expect(after[0]!.bytes!.byteLength % 512).toBe(0); // whole 512-byte records
        const entries = decodeTar(after[0]!.bytes!);
        expect(entries.length).toBe(1); // single-entry archive, terminator respected
        expect(entries[0]!.name).toBe(spoolName);
        expect(entries[0]!.mode).toBe(0o644);
        expect(entries[0]!.typeflag).toBe("0");
        expect(entries[0]!.size).toBe(new TextEncoder().encode(contents).byteLength);
        expect(entries[0]!.checksumValid).toBe(true);
        expect(entries[0]!.contents).toBe(contents);
      },
    );
  });

  // empty body stays a valid spool (carried Task-5 minor (b) edge, re-based on R-P2-34):
  // zero-size entry, valid checksum, no data blocks.
  test('putFile contents === "": single zero-size entry still valid', async () => {
    await withEngine(
      engine((rec) =>
        rec.method === "PUT" && rec.path === "/v1.43/containers/c1/archive"
          ? { status: 204 }
          : undefined,
      ),
      async (client, calls) => {
        await client.putFile("c1", "/tmp", spoolName, "");
        const entries = decodeTar(calls()[2]!.bytes!);
        expect(entries.length).toBe(1);
        expect(entries[0]!.name).toBe(spoolName);
        expect(entries[0]!.size).toBe(0);
        expect(entries[0]!.checksumValid).toBe(true);
        expect(entries[0]!.contents).toBe("");
      },
    );
  });

  // Documented success replies are 204 (and 200 on some builds) — both must resolve.
  test("putFile: 200 also counts as success", async () => {
    await withEngine(
      engine((rec) =>
        rec.method === "PUT" && rec.path === "/v1.43/containers/c1/archive"
          ? { status: 200 }
          : undefined,
      ),
      async (client) => {
        await client.putFile("c1", "/tmp", spoolName, "x"); // must resolve, not throw
      },
    );
  });

  test("putFile non-2xx ⇒ EngineApiError with numeric status (R-P2-21)", async () => {
    await withEngine(
      engine((rec) =>
        rec.method === "PUT" && rec.path === "/v1.43/containers/ghost/archive"
          ? { status: 404, json: { message: "no such container: ghost" } }
          : undefined,
      ),
      async (client) => {
        const err = await client.putFile("ghost", "/tmp", "x", "data").then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(EngineApiError);
        expect((err as EngineApiError).status).toBe(404);
        expect((err as Error).message).toContain("HTTP 404");
      },
    );
  });
});

describe("archive bytes (R-P2-36: host-mediated backup/restore byte legs)", () => {
  test("putFileBytes: same PUT archive endpoint/shape as putFile, raw bytes in the tar body", async () => {
    const payload = Uint8Array.from([0, 255, 7, 64, 128]); // binary-safe — no UTF-8 round-trip
    await withEngine(
      engine((rec) =>
        rec.method === "PUT" && rec.path === "/v1.43/containers/c1/archive"
          ? { status: 204 }
          : undefined,
      ),
      async (client, calls) => {
        await client.putFileBytes("c1", "/var/backups", "snap.sqsh", payload);
        const after = calls().slice(2);
        expect(after.length).toBe(1);
        expect(after[0]!.method).toBe("PUT");
        expect(after[0]!.path).toBe("/v1.43/containers/c1/archive");
        expect(after[0]!.query).toBe("path=%2Fvar%2Fbackups");
        expect(after[0]!.contentType).toBe("application/x-tar");
        const entries = decodeTar(after[0]!.bytes!);
        expect(entries.length).toBe(1);
        expect(entries[0]!.name).toBe("snap.sqsh");
        expect(entries[0]!.mode).toBe(0o644);
        expect(entries[0]!.typeflag).toBe("0");
        expect(entries[0]!.size).toBe(payload.byteLength);
        expect(entries[0]!.checksumValid).toBe(true);
      },
    );
  });

  test("putFileBytes → getArchiveBytes round-trips raw binary through the fake engine", async () => {
    const payload = Uint8Array.from([0, 255, 7, 64, 128, 0]);
    await withEngine(
      engine(() => undefined), // fake archive store serves both legs
      async (client) => {
        await client.putFileBytes("c1", "/var/backups", "rt.sqsh", payload);
        const got = await client.getArchiveBytes("c1", "/var/backups/rt.sqsh");
        expect(Array.from(got)).toEqual([0, 255, 7, 64, 128, 0]);
      },
    );
  });

  test("getArchiveBytes hits GET /containers/{id}/archive?path=<enc> (path URL-encoded)", async () => {
    await withEngine(
      engine(() => undefined),
      async (client, calls) => {
        await client.putFileBytes("c1", "/var/backups", "e s.sqsh", Uint8Array.from([1]));
        await client.getArchiveBytes("c1", "/var/backups/e s.sqsh");
        const get = calls()
          .slice(2)
          .find((c) => c.method === "GET" && c.path === "/v1.43/containers/c1/archive")!;
        expect(get.query).toBe("path=%2Fvar%2Fbackups%2Fe%20s.sqsh");
      },
    );
  });

  test("getArchiveBytes rejects a multi-entry archive (unexpected archive entry count)", async () => {
    const multi = Uint8Array.from([
      ...tarEntryBytes("a", Uint8Array.from([1])),
      ...tarEntryBytes("b", Uint8Array.from([2])),
      ...new Uint8Array(512),
    ]);
    await withEngine(
      engine((rec) =>
        rec.method === "GET" && rec.path === "/v1.43/containers/c1/archive"
          ? { bytes: multi, headers: { "content-type": "application/x-tar" } }
          : undefined,
      ),
      async (client) => {
        const err = await client.getArchiveBytes("c1", "/var/backups/a.sqsh").then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toContain("unexpected archive entry count");
      },
    );
  });

  test("getArchiveBytes rejects a non-regular entry type", async () => {
    const dirEntry = tarEntryBytes("a/", Uint8Array.from([]));
    dirEntry[156] = 0x35; // typeflag '5' — directory
    await withEngine(
      engine((rec) =>
        rec.method === "GET" && rec.path === "/v1.43/containers/c1/archive"
          ? { bytes: Uint8Array.from([...dirEntry, ...new Uint8Array(512)]) }
          : undefined,
      ),
      async (client) => {
        const err = await client.getArchiveBytes("c1", "/var/backups/a").then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toContain("not a regular file");
      },
    );
  });

  test("getArchiveBytes malformed size guard throws loudly", async () => {
    const bogus = tarEntryBytes("a", Uint8Array.from([1]));
    bogus.set(new TextEncoder().encode(`${"7".repeat(11)}\0`), 124); // octal 77777777777 ≈ 268 MB
    await withEngine(
      engine((rec) =>
        rec.method === "GET" && rec.path === "/v1.43/containers/c1/archive"
          ? { bytes: Uint8Array.from([...bogus, ...new Uint8Array(512)]) }
          : undefined,
      ),
      async (client) => {
        const err = await client.getArchiveBytes("c1", "/var/backups/a.sqsh").then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toContain("malformed entry size");
      },
    );
  });

  test("getArchiveBytes size not NUL-terminated in the 100-byte name field rejected", async () => {
    const packed = tarEntryBytes("x".repeat(100), Uint8Array.from([1]));
    await withEngine(
      engine((rec) =>
        rec.method === "GET" && rec.path === "/v1.43/containers/c1/archive"
          ? { bytes: Uint8Array.from([...packed, ...new Uint8Array(512)]) }
          : undefined,
      ),
      async (client) => {
        const err = await client.getArchiveBytes("c1", "/var/backups/x").then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toContain("name field");
      },
    );
  });

  test("getArchiveBytes missing file ⇒ EngineApiError.status === 404 (R-P2-21)", async () => {
    await withEngine(
      engine(() => undefined),
      async (client) => {
        const err = await client.getArchiveBytes("c1", "/var/backups/ghost.sqsh").then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(EngineApiError);
        expect((err as EngineApiError).status).toBe(404);
        expect((err as Error).message).toContain("HTTP 404");
      },
    );
  });

  test("getArchiveBytes non-2xx (500) ⇒ EngineApiError with numeric status", async () => {
    await withEngine(
      engine((rec) =>
        rec.method === "GET" && rec.path === "/v1.43/containers/c1/archive"
          ? { status: 500, text: "engine boom" }
          : undefined,
      ),
      async (client) => {
        const err = await client.getArchiveBytes("c1", "/var/backups/a.sqsh").then(
          () => null,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(EngineApiError);
        expect((err as EngineApiError).status).toBe(500);
      },
    );
  });

  // putFile keeps its string contract (f1 spool) — encode-then-delegate must equal putFileBytes.
  test("putFile delegates to putFileBytes with UTF-8-encoded contents (f1 spool unchanged)", async () => {
    await withEngine(
      engine(() => undefined),
      async (client) => {
        await client.putFile("c1", "/var/backups", "s.sqsh", '{"a":1}');
        const got = await client.getArchiveBytes("c1", "/var/backups/s.sqsh");
        expect(new TextDecoder().decode(got)).toBe('{"a":1}');
      },
    );
  });
});

describe("exec response demux edges (R-P2-21 carried Task 4 minors)", () => {
  async function execWithResponse(
    respBytes: Uint8Array<ArrayBuffer>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    let result: { exitCode: number; stdout: string; stderr: string } | undefined;
    await withEngine(
      engine((rec) => {
        if (rec.path === "/v1.43/containers/c1/exec") return { status: 201, json: { Id: "ex1" } };
        if (rec.path === "/v1.43/exec/ex1/start") return { bytes: respBytes };
        if (rec.path === "/v1.43/exec/ex1/json") return { json: { ExitCode: 0, Running: false } };
        return undefined;
      }),
      async (client) => {
        result = await client.exec("c1", ["sh"]);
      },
    );
    if (result === undefined) throw new Error("exec never ran");
    return result;
  }

  test("zero-length frame decodes to empty and the walk continues to following frames", async () => {
    const bytes = Uint8Array.from([...frame(1, ""), ...frame(1, "tail"), ...frame(2, "")]);
    const res = await execWithResponse(bytes);
    expect(res).toEqual({ exitCode: 0, stdout: "tail", stderr: "" });
  });

  test("truncated frame (declared size > remaining bytes) decodes what is present and stops", async () => {
    const truncated = Uint8Array.from([
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      10,
      ...new TextEncoder().encode("abcd"),
    ]);
    const res = await execWithResponse(truncated);
    expect(res.stdout).toBe("abcd");
    expect(res.stderr).toBe("");
  });

  test("multi-byte character split across frame boundary decodes without U+FFFD (streaming decoder)", async () => {
    const payload = new TextEncoder().encode("é€"); // C3 A9 E2 82 AC → split 3/2
    const f1 = [1, 0, 0, 0, 0, 0, 0, 3, ...payload.subarray(0, 3)];
    const f2 = [1, 0, 0, 0, 0, 0, 0, 2, ...payload.subarray(3)];
    const res = await execWithResponse(Uint8Array.from([...f1, ...f2]));
    expect(res.stdout).toBe("é€");
    expect(res.stdout.includes("�")).toBe(false);
  });
});

describe("unix endpoint transport (option pinned via fetchImpl capture; live unix = Task 15)", () => {
  test('endpoint "/var/run/docker.sock" → base http://localhost + unix option on every init', async () => {
    const captured: { url: string; init: RequestInit | undefined }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      captured.push({ url, init });
      const path = new URL(url).pathname;
      if (path === "/_ping")
        return new Response("OK", { headers: { "content-type": "text/plain" } });
      if (path === "/version")
        return new Response(JSON.stringify({ ApiVersion: "1.43", ServerVersion: "fake" }), {
          headers: { "content-type": "application/json" },
        });
      if (path === "/v1.43/networks")
        return new Response("[]", { headers: { "content-type": "application/json" } });
      return new Response(`unexpected ${path}`, { status: 500 });
      // typeof fetch carries a `preconnect` member the fake omits; narrow cast.
    }) as unknown as typeof fetch;
    const client = new DockerClient({
      endpoint: "/var/run/docker.sock",
      apiVersion: "v1.43",
      fetchImpl,
    });
    await client.ping();
    await client.listNetworkNames();
    expect(captured.length).toBe(3);
    for (const c of captured) {
      expect(c.url.startsWith("http://localhost/")).toBe(true);
      // DOM RequestInit doesn't declare Bun's `unix` option — narrow read cast.
      expect((c.init as (RequestInit & { unix?: string }) | undefined)?.unix).toBe(
        "/var/run/docker.sock",
      );
    }
    expect(await client.ping()).toEqual({ apiVersion: "v1.43" });
  });

  test("tcp endpoint init carries NO unix option", async () => {
    const captured: (RequestInit | undefined)[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      captured.push(init);
      const path = new URL(String(input)).pathname;
      if (path === "/_ping") return new Response("OK");
      if (path === "/version")
        return new Response(JSON.stringify({ ApiVersion: "1.43", ServerVersion: "fake" }));
      return new Response("[]");
      // typeof fetch carries a `preconnect` member the fake omits; narrow cast.
    }) as unknown as typeof fetch;
    const client = new DockerClient({
      endpoint: "tcp://127.0.0.1:1",
      apiVersion: "v1.43",
      fetchImpl,
    });
    await client.listNetworkNames();
    expect(captured.length).toBe(3);
    for (const init of captured)
      expect((init as (RequestInit & { unix?: string }) | undefined)?.unix).toBeUndefined();
  });
});

describe("config integration", () => {
  test("default SandboxBlock.docker values feed a working client (tcp leg against fake)", async () => {
    const cfg = parseSelfHostConfig(
      JSON.stringify({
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
      }),
    )!;
    expect(cfg.sandbox!.docker.endpoint).toBe("tcp://mosoo-docker-proxy:2375");
    expect(cfg.sandbox!.docker.apiVersion).toBe("v1.43");
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/networks/mosoo-control"
          ? { json: { Name: "mosoo-control" } }
          : undefined,
      ),
      async (client) => {
        await client.ensureNetwork("mosoo-control"); // GET 200 path → no create; negotiation prefix = cfg v1.43
      },
    );
  });
});

describe("listNetworksWithSubnets (session address pool)", () => {
  test("maps IPAM config entries; keeps IPv4 only", async () => {
    await withEngine(
      engine((rec) =>
        rec.path === "/v1.43/networks"
          ? {
              json: [
                {
                  Name: "mosoo-sbx-1",
                  IPAM: { Config: [{ Subnet: "172.16.0.0/24" }, { Subnet: "fd00::/64" }] },
                },
                { Name: "docker0", IPAM: {} },
              ],
            }
          : undefined,
      ),
      async (client) => {
        expect(await client.listNetworksWithSubnets()).toEqual([
          { name: "mosoo-sbx-1", subnets: ["172.16.0.0/24"] },
          { name: "docker0", subnets: [] },
        ]);
      },
    );
  });
});
