import { describe, expect, test } from "bun:test";

import {
  allocateSubnet,
  cidrOverlaps,
  isValidCidr,
  isValidPoolCidr,
  parseIpv4Cidr,
  poolCapacity,
  poolGuardOverlapError,
  poolSubnets,
} from "../src/sandbox/network-pool";

describe("parseIpv4Cidr", () => {
  test("parses aligned default pool", () => {
    expect(parseIpv4Cidr("172.16.0.0/12")).toEqual({ base: 0xac100000, prefix: 12 });
  });
  test("rejects garbage", () => {
    for (const bad of ["172.16.0.0", "256.0.0.0/8", "172.16.0.0/33", "abc/12", "172.16.0.0/x"])
      expect(() => parseIpv4Cidr(bad)).toThrow(/invalid IPv4 CIDR/);
  });
});

describe("validators", () => {
  test("pool needs prefix ≤ /24 and alignment", () => {
    expect(isValidPoolCidr("172.16.0.0/12")).toBe(true);
    expect(isValidPoolCidr("10.0.0.0/8")).toBe(true);
    expect(isValidPoolCidr("192.168.7.0/24")).toBe(true);
    expect(isValidPoolCidr("172.16.0.0/25")).toBe(false); // pool smaller than /24: zero capacity
    expect(isValidPoolCidr("172.16.5.0/12")).toBe(false); // not aligned to its prefix
    expect(isValidCidr("172.16.5.0/12")).toBe(true); // guards only require validity
  });
});

describe("cidrOverlaps", () => {
  test("classless overlap", () => {
    expect(cidrOverlaps("172.16.0.0/24", "172.16.0.0/12")).toBe(true);
    expect(cidrOverlaps("172.16.0.0/24", "172.17.0.0/16")).toBe(false);
    expect(cidrOverlaps("172.16.0.0/24", "172.16.1.0/24")).toBe(false);
  });
});

describe("pool arithmetic", () => {
  test("capacity = 2^(24−prefix)", () => {
    expect(poolCapacity("172.16.0.0/16")).toBe(256);
    expect(poolCapacity("172.16.0.0/12")).toBe(4096);
    expect(poolCapacity("10.0.0.0/8")).toBe(65536);
    expect(() => poolCapacity("10.0.0.0/25")).toThrow(/smaller than \/24/);
  });
  test("subnets enumerate in order", () => {
    expect(Array.from(poolSubnets("10.0.0.0/24"))).toEqual(["10.0.0.0/24"]); // a /24 pool yields one subnet
    expect(poolSubnets("172.16.5.0/24").next().value).toBe("172.16.5.0/24");
    expect(Array.from(poolSubnets("172.16.0.0/22"))[2]).toBe("172.16.2.0/24");
  });
});

describe("allocateSubnet", () => {
  test("skips used including classless parents", () => {
    expect(allocateSubnet("172.16.0.0/12", [])).toBe("172.16.0.0/24");
    expect(allocateSubnet("172.16.0.0/12", ["172.17.0.0/16"])).toBe("172.16.0.0/24"); // docker0 does not block
    expect(allocateSubnet("172.16.0.0/12", ["172.16.0.0/24", "172.16.1.0/24"])).toBe(
      "172.16.2.0/24",
    );
    expect(allocateSubnet("172.16.0.0/12", ["172.16.0.0/23"])).toBe("172.16.2.0/24"); // a covering parent blocks two
  });
  test("tolerates junk and IPv6 entries in used", () => {
    expect(allocateSubnet("10.0.0.0/24", ["fd00::/64", "not-a-cidr"])).toBe("10.0.0.0/24");
  });
  test("exhaustion returns null", () => {
    expect(allocateSubnet("10.0.5.0/24", ["10.0.5.0/24"])).toBeNull();
  });
});

describe("poolGuardOverlapError", () => {
  // The launcher's boot gate (sandbox-network-design.md §5) as a pure function —
  // the message text is contract: leg c of the Linux evidence quotes it verbatim.
  test("names the first overlapping guard in the exact operator message", () => {
    expect(
      poolGuardOverlapError("172.16.0.0/12", ["10.0.0.0/8", "172.20.0.0/16", "172.17.0.0/16"]),
    ).toBe(
      "session network pool 172.16.0.0/12 overlaps host guard CIDR 172.20.0.0/16 — move the pool to a free range",
    );
  });
  test("clean pool and empty guards pass", () => {
    expect(poolGuardOverlapError("172.16.0.0/12", [])).toBeUndefined();
    expect(
      poolGuardOverlapError("172.16.0.0/12", ["10.0.0.0/8", "192.168.1.0/24"]),
    ).toBeUndefined();
  });
  test("a guard that CONTAINS the pool overlaps too", () => {
    expect(poolGuardOverlapError("10.30.0.0/16", ["10.0.0.0/8"])).toBe(
      "session network pool 10.30.0.0/16 overlaps host guard CIDR 10.0.0.0/8 — move the pool to a free range",
    );
  });
});
