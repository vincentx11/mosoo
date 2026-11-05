// Address-pool arithmetic for /24 session bridges (docs/selfhost/sandbox-network-design.md §5).
// Pure bit math on IPv4 CIDRs — no I/O, no Docker knowledge, so allocation stays unit-testable.
// All 32-bit addresses are kept unsigned via `>>> 0`.

const CIDR_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;

export function parseIpv4Cidr(cidr: string): { base: number; prefix: number } {
  const m = CIDR_RE.exec(cidr);
  if (!m) throw new Error(`invalid IPv4 CIDR: ${cidr}`);
  const octets = [m[1], m[2], m[3], m[4]].map(Number);
  const prefix = Number(m[5]);
  if (octets.some((o) => o > 255) || prefix > 32) throw new Error(`invalid IPv4 CIDR: ${cidr}`);
  const base = ((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0;
  return { base, prefix };
}

export function isValidCidr(cidr: string): boolean {
  try {
    parseIpv4Cidr(cidr);
    return true;
  } catch {
    return false;
  }
}

function maskFor(prefix: number): number {
  return prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
}

function masked(base: number, prefix: number): number {
  return (base & maskFor(prefix)) >>> 0;
}

function isAligned(base: number, prefix: number): boolean {
  return masked(base, prefix) === base;
}

export function isValidPoolCidr(cidr: string): boolean {
  let parsed: { base: number; prefix: number };
  try {
    parsed = parseIpv4Cidr(cidr);
  } catch {
    return false;
  }
  // A pool must split into whole /24 bridges: at most /24 prefix and aligned to it.
  return parsed.prefix <= 24 && isAligned(parsed.base, parsed.prefix);
}

function parsePoolOrThrow(pool: string): { base: number; prefix: number } {
  const parsed = parseIpv4Cidr(pool);
  if (parsed.prefix > 24) {
    throw new Error(`pool ${pool} is smaller than /24: it cannot hold a single bridge`);
  }
  if (!isAligned(parsed.base, parsed.prefix)) {
    throw new Error(`pool ${pool} is not aligned to its prefix`);
  }
  return parsed;
}

function overlapsParsed(
  a: { base: number; prefix: number },
  b: { base: number; prefix: number },
): boolean {
  // Two CIDRs overlap iff the shorter one is contained in the longer:
  // their addresses agree on the first min(prefix) bits.
  const shared = Math.min(a.prefix, b.prefix);
  return masked(a.base, shared) === masked(b.base, shared);
}

export function cidrOverlaps(a: string, b: string): boolean {
  return overlapsParsed(parseIpv4Cidr(a), parseIpv4Cidr(b));
}

// The launcher's boot gate (design §5): if the pool overlaps an operator-declared
// host guard CIDR, returning the message to fail startup with — a silent hijack of
// host traffic is far worse than a config error. undefined means the pool is clear.
// Guards are schema-validated CIDRs; the first overlap names the guard to change.
export function poolGuardOverlapError(pool: string, guards: readonly string[]): string | undefined {
  for (const guard of guards) {
    if (cidrOverlaps(pool, guard)) {
      return `session network pool ${pool} overlaps host guard CIDR ${guard} — move the pool to a free range`;
    }
  }
  return undefined;
}

export function poolCapacity(pool: string): number {
  const { prefix } = parsePoolOrThrow(pool);
  return 2 ** (24 - prefix);
}

function toDotted(addr: number): string {
  return [(addr >>> 24) & 255, (addr >>> 16) & 255, (addr >>> 8) & 255, addr & 255].join(".");
}

export function* poolSubnets(pool: string): Generator<string> {
  const { base, prefix } = parsePoolOrThrow(pool);
  const end = base + 2 ** (32 - prefix);
  for (let addr = base; addr < end; addr += 256) {
    yield `${toDotted(addr)}/24`;
  }
}

export function allocateSubnet(pool: string, used: string[]): string | null {
  const { base, prefix } = parsePoolOrThrow(pool);
  const parsedUsed: { base: number; prefix: number }[] = [];
  for (const entry of used) {
    try {
      parsedUsed.push(parseIpv4Cidr(entry));
    } catch {
      // IPv6 or malformed entries never block an IPv4 /24 candidate.
      continue;
    }
  }
  const end = base + 2 ** (32 - prefix);
  for (let addr = base; addr < end; addr += 256) {
    const candidate = { base: addr >>> 0, prefix: 24 };
    if (!parsedUsed.some((u) => overlapsParsed(candidate, u))) {
      return `${toDotted(addr)}/24`;
    }
  }
  return null;
}
