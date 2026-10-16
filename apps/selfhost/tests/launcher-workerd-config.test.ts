import { describe, expect, test } from "bun:test";

import { renderWorkerdConfig } from "../src/launcher/workerd-config";

const rendered = renderWorkerdConfig({
  bundleFileName: "bundle.mjs",
  socketAddress: "127.0.0.1:8787",
  doStoragePath: "/tmp/ms/do",
  vars: { WEB_ORIGIN: "http://127.0.0.1:8787" },
  jsonBindings: { MOSOO_SELFHOST_CONFIG: '{"a":1}' },
  durableObjectClasses: ["Session"],
});

describe("renderWorkerdConfig", () => {
  test("emits the pinned capnp skeleton", () => {
    expect(rendered).toContain('using Workerd = import "/workerd/workerd.capnp";');
    expect(rendered).toContain('esModule = embed "bundle.mjs"');
    expect(rendered).toContain('compatibilityDate = "2026-06-01"');
    expect(rendered).toContain('compatibilityFlags = ["nodejs_compat"]');
    expect(rendered).toContain("WEB_ORIGIN");
    expect(rendered).toContain("MOSOO_SELFHOST_CONFIG");
    expect(rendered).toContain('durableObjectStorage = ( localDisk = "do-storage" )');
    expect(rendered).toContain('uniqueKey = "Session"');
    expect(rendered).toContain('address = "127.0.0.1:8787"');
  });
  test("escapes JSON binding payloads as capnp text", () => {
    expect(rendered).toContain('json = "{\\"a\\":1}"');
  });
});
