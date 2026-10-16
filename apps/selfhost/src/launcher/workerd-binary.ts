import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const binaryName = process.platform === "win32" ? "workerd.exe" : "workerd";

// apps/selfhost/src/launcher → repo root (4 levels up)
const repoRoot = join(import.meta.dir, "..", "..", "..", "..");

// Platform-specific optional-dep package name (mirrors workerd/install.js).
const platformPackage =
  process.platform === "win32"
    ? "@cloudflare/workerd-windows-64"
    : process.platform === "darwin"
      ? process.arch === "arm64"
        ? "@cloudflare/workerd-darwin-arm64"
        : "@cloudflare/workerd-darwin-64"
      : process.arch === "arm64"
        ? "@cloudflare/workerd-linux-arm64"
        : "@cloudflare/workerd-linux-64";

const REAL_BINARY_THRESHOLD = 1 << 20; // 1 MiB — .bin shims are tiny; the real binary is ~100 MiB

function isRealBinary(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return statSync(path).size > REAL_BINARY_THRESHOLD;
  } catch {
    return false;
  }
}

function findRealBinaryInBunLayout(): string | null {
  const bunDir = join(repoRoot, "node_modules", ".bun");
  if (!existsSync(bunDir)) return null;
  // Bun's flat layout uses `+` as scope separator (e.g. `@cloudflare+workerd-windows-64@1.x.y`).
  const bunPackagePrefix = `${platformPackage.replace("/", "+")}@`;
  try {
    for (const entry of readdirSync(bunDir)) {
      if (!entry.startsWith(bunPackagePrefix)) continue;
      const candidate = join(bunDir, entry, "node_modules", platformPackage, "bin", binaryName);
      if (isRealBinary(candidate)) return candidate;
    }
  } catch {}
  return null;
}

export function resolveWorkerdBinary(): string | null {
  const override = process.env["MOSOO_WORKERD_BIN"];
  if (override) return override;

  // 1. The real platform binary (resolved through the optional-dep package).
  const real = findRealBinaryInBunLayout();
  if (real) return real;

  // npm-style nested layout (non-Bun installs)
  const npmCandidates = [
    join(repoRoot, "node_modules", platformPackage, "bin", binaryName),
    join(import.meta.dir, "..", "..", "node_modules", platformPackage, "bin", binaryName),
  ];
  for (const candidate of npmCandidates) {
    if (isRealBinary(candidate)) return candidate;
  }

  // 2. .bin shim (may be a bootstrapper on Windows — the real binary is preferred above).
  const shimCandidates = [
    join(import.meta.dir, "..", "..", "node_modules", ".bin", binaryName),
    join(repoRoot, "node_modules", ".bin", binaryName),
  ];
  for (const candidate of shimCandidates) {
    if (existsSync(candidate)) return candidate;
  }

  return Bun.which("workerd");
}
