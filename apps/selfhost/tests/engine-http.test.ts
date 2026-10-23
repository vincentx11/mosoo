import { describe, expect, test } from "bun:test";

import { engineFetch } from "../src/sandbox/engine-http";

// LIVE-INCIDENT-2026-10-28 coverage for the engine transport that replaced Bun's global fetch
// (300s hard cap on a pending response; engineFetch must have none). The 350s ceiling is not
// re-tested here — that leg was proven on the deployed PoC host; these cases pin the fetch
// surface DockerClient depends on.

async function withServer(run: (origin: string, port: number) => Promise<void>) {
  const seen: { method: string; path: string; body: number }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const buf = req.method === "GET" || req.method === "DELETE" ? null : await req.arrayBuffer();
      seen.push({
        method: req.method,
        path: `${url.pathname}${url.search}`,
        body: buf?.byteLength ?? 0,
      });
      if (url.pathname === "/json") return Response.json({ Id: "abc" });
      if (url.pathname === "/empty204") return new Response(null, { status: 204 });
      if (url.pathname === "/missing") return new Response("no such container", { status: 404 });
      if (url.pathname === "/slow") {
        await new Promise((resolve) => setTimeout(resolve, 3200));
        return new Response("late", { status: 200 });
      }
      if (url.pathname === "/echo-bytes") {
        const echoed = new Uint8Array(buf ?? new ArrayBuffer(0));
        return new Response(echoed, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  try {
    await run(`http://127.0.0.1:${server.port}`, server.port ?? 0);
  } finally {
    await server.stop(true);
  }
  return seen;
}

describe("engineFetch", () => {
  test("json round trip with content-type and content-length", async () => {
    const seen = await withServer(async (origin) => {
      const res = await engineFetch(`${origin}/json`, {
        method: "POST",
        body: JSON.stringify({ hello: "world" }),
      });
      expect(res.status).toBe(200);
      expect(res.ok).toBe(true);
      expect(await res.json()).toEqual({ Id: "abc" });
    });
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.path).toBe("/json");
    expect(seen[0]?.body).toBe(JSON.stringify({ hello: "world" }).length);
  });

  test("binary Uint8Array body is sent byte-exact", async () => {
    await withServer(async (origin) => {
      const payload = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
      const res = await engineFetch(`${origin}/echo-bytes`, { method: "PUT", body: payload });
      expect(res.status).toBe(200);
      const echoed = new Uint8Array(await res.arrayBuffer());
      expect(echoed.length).toBe(payload.length);
      expect(Array.from(echoed)).toEqual(Array.from(payload));
    });
  });

  test("204 resolves with a null body (archive PUT success shape)", async () => {
    await withServer(async (origin) => {
      const res = await engineFetch(`${origin}/empty204`, { method: "PUT", body: "x" });
      expect(res.status).toBe(204);
      expect(res.ok).toBe(true);
      expect(await res.text()).toBe("");
    });
  });

  test("non-2xx does not throw — callers branch on status (R-P2-21)", async () => {
    await withServer(async (origin) => {
      const res = await engineFetch(`${origin}/missing`);
      expect(res.status).toBe(404);
      expect(res.ok).toBe(false);
      expect(await res.text()).toBe("no such container");
    });
  });

  test("a response held longer than any Bun-fetch default still completes", async () => {
    // 3.2s delay: the deployed engine cap was 300s; every fetch-parked leg longer than a few
    // seconds must simply wait. The 400s proof ran live on the PoC host (node:http, 200).
    await withServer(async (origin) => {
      const t0 = Date.now();
      const res = await engineFetch(`${origin}/slow`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("late");
      expect(Date.now() - t0).toBeGreaterThanOrEqual(3000);
    });
  });

  test("abort signal rejects", async () => {
    await withServer(async (origin) => {
      const controller = new AbortController();
      controller.abort();
      const error = await engineFetch(`${origin}/json`, {
        signal: controller.signal,
      }).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
    });
  });

  test("unix socketPath transport", async () => {
    // Bun on Windows emulates AF_UNIX unreliably in CI; the socketPath leg only runs on unixy
    // platforms. The production unix endpoint (R-P3-SOCKFIX fallback) is exercised on the
    // Linux A-gate.
    if (process.platform === "win32") return;
    const path = `/tmp/mosoo-engine-fetch-test-${process.pid}.sock`;
    const server = Bun.serve({ unix: path, fetch: () => Response.json({ Id: "uds" }) });
    try {
      const res = await engineFetch("http://localhost/version", { unix: path } as never);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ Id: "uds" });
    } finally {
      await server.stop(true);
    }
  });
});
