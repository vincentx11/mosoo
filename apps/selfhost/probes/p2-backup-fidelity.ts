#!/usr/bin/env bun
/**
 * P2 — backup-chain mechanism fidelity probe.
 *
 * Exercises the exact spec §2.2 createBackup / restore chain against a real
 * MinIO on the PoC Mac host. Run from the Windows workstation with `bun`; all
 * container ops happen on the Mac over ssh.
 *
 * Controller rulings baked in:
 *   R14-a  run with bun FROM Windows, drive Mac over ssh
 *   R14-b  MinIO image = local tag minio:RELEASE.20250907161309 (id f88e36e8cfcc)
 *   R14-c  network mosoo-p2, containers mosoo-p2-{minio,target,restore}
 *
 * Actual run date: 2026-10-16.
 */

import { randomUUID } from "node:crypto";

import { S3Client } from "../src/r2/s3.ts";

// ── constants ──────────────────────────────────────────────────────────────
const SSH_KEY = (process.env.SSH_KEY || "~/.ssh/mosoo-poc").replace(
  /^~/u,
  process.env.USERPROFILE || process.env.HOME || ".",
);
const HOST = "<user>@<POC_HOST>";
const SSH_ARGS = [
  "-i",
  SSH_KEY,
  "-o",
  "BatchMode=yes",
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  "ConnectTimeout=10",
];
const POC = "/Users/vbot/workspace/mosoo-poc";
const NET = "mosoo-p2";
const MINIO_NAME = "mosoo-p2-minio";
const TARGET_NAME = "mosoo-p2-target";
const RESTORE_NAME = "mosoo-p2-restore";
const MINIO_IMAGE = "minio:RELEASE.20250907161309";
const SANDBOX_IMAGE = "cloudflare/sandbox:0.12.9";
const MINIO_ACCESS = "mosoo";
const MINIO_SECRET = "mosoosecret";
const BUCKET = "mosoo-p2-backup";
// presign endpoint for container-side curl = published port on Mac host
const PRESIGN_ENDPOINT = "http://host.docker.internal:9000";
// host-side endpoint (Windows → Mac)
const HOST_ENDPOINT = "http://<POC_HOST>:9000";

// ── spawn env: bypass corporate proxy ──────────────────────────────────────
const SPAWN_ENV: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v !== undefined) {
    const up = k.toUpperCase();
    if (up === "HTTP_PROXY" || up === "HTTPS_PROXY" || up === "NO_PROXY") continue;
    SPAWN_ENV[k] = v;
  }
}
SPAWN_ENV.NO_PROXY = "*";

// ── helpers ────────────────────────────────────────────────────────────────
type ExecResult = { stdout: string; stderr: string; exitCode: number };

async function ssh(remoteCmd: string, stdin?: string): Promise<ExecResult> {
  // prepend PATH export — zsh on the Mac doesn't include /usr/local/bin by default;
  // docker lives there. Same pattern as p1-daemon.sh (and R14-a).
  const wrapped = `export PATH="/usr/local/bin:$PATH"; ${remoteCmd}`;
  const args = ["ssh", ...SSH_ARGS, HOST, wrapped];
  const proc = Bun.spawn(args, {
    stdin: stdin !== undefined ? new Blob([stdin]).stream() : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: SPAWN_ENV,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout: stdout.trimEnd(), stderr: stderr.trimEnd(), exitCode };
}

async function retry<T>(
  label: string,
  n: number,
  delayMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < n; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < n - 1) {
        console.log(`  [retry ${label}] attempt ${i + 1}/${n} failed, sleeping ${delayMs}ms`);
        await Bun.sleep(delayMs);
      }
    }
  }
  throw new Error(`${label}: all ${n} attempts failed. Last: ${String(lastErr)}`);
}

function nowIso(): string {
  return new Date().toISOString();
}

function redactUrl(u: string): string {
  // replace the query string wholesale — presigned URLs have X-Amz-Signature etc.
  const idx = u.indexOf("?");
  if (idx < 0) return u;
  return `${u.slice(0, idx)}?httpsignature=<redacted>`;
}

function redactRecord(obj: unknown): unknown {
  const s = typeof obj === "string" ? obj : JSON.stringify(obj);
  return s
    .replace(/httpsignature=[A-Za-z0-9+/=%]+/gi, "httpsignature=<redacted>")
    .replace(/X-Amz-Signature=[A-Fa-f0-9]+/g, "X-Amz-Signature=<redacted>")
    .replace(
      /[?&](X-Amz-Algorithm|X-Amz-Credential|X-Amz-Date|X-Amz-Expires|X-Amz-SignedHeaders)=[^&\s"']*/g,
      "$1=<redacted>",
    );
}

// ── probe main ─────────────────────────────────────────────────────────────
interface Step {
  name: string;
  status: "ok" | "fail" | "skip";
  t0: string;
  t1: string;
  durationMs: number;
  detail: unknown;
}

const steps: Step[] = [];
const report: Record<string, unknown> = {
  runDate: nowIso(),
  probeFile: "apps/selfhost/probes/p2-backup-fidelity.ts",
  rulings: {
    "R14-a": "run with bun FROM Windows, drive Mac over ssh",
    "R14-b": `MinIO image tag minio:RELEASE.20250907161309 (id f88e36e8cfcc)`,
    "R14-c": "network mosoo-p2, containers mosoo-p2-{minio,target,restore}",
  },
};

function stepStart(name: string): { t0: string; timer: () => { t1: string; durationMs: number } } {
  const t0 = nowIso();
  const start = Date.now();
  return {
    t0,
    timer: () => ({ t1: nowIso(), durationMs: Date.now() - start }),
  };
}
function recordStep(
  name: string,
  status: Step["status"],
  t0: string,
  timer: () => { t1: string; durationMs: number },
  detail: unknown,
) {
  const { t1, durationMs } = timer();
  steps.push({ name, status, t0, t1, durationMs, detail });
}

async function main() {
  const backupUuid = randomUUID();
  const dataKey = `backups/${backupUuid}/data.sqsh`;
  const metaKey = `backups/${backupUuid}/meta.json`;
  report.backupUuid = backupUuid;
  report.dataKey = dataKey;
  report.metaKey = metaKey;

  // ── host facts ─────────────────────────────────────────────────────────
  {
    const { t0, timer } = stepStart("host-facts");
    const sw = await ssh("sw_vers");
    const un = await ssh("uname -m");
    const dv = await ssh(
      "docker version --format '{{.Server.Version}} | {{.Server.Arch}} | {{.Server.GitCommit}}'",
    );
    const minioId = await ssh("docker images --format '{{.ID}}' minio:RELEASE.20250907161309");
    const sandboxId = await ssh("docker images --format '{{.ID}}' cloudflare/sandbox:0.12.9");
    const hostFacts = {
      sw_vers: sw.stdout,
      uname_m: un.stdout,
      docker_version: dv.stdout,
      minio_image_id: minioId.stdout,
      sandbox_image_id: sandboxId.stdout,
    };
    recordStep("host-facts", "ok", t0, timer, hostFacts);
    report.hostFacts = hostFacts;
    console.log("host facts:", JSON.stringify(hostFacts));
  }

  // ── idempotent pre-cleanup (R14-c + M13-1) ─────────────────────────────
  {
    const { t0, timer } = stepStart("pre-cleanup");
    const cmds = [
      `docker rm -f ${MINIO_NAME} 2>/dev/null || true`,
      `docker rm -f ${TARGET_NAME} 2>/dev/null || true`,
      `docker rm -f ${RESTORE_NAME} 2>/dev/null || true`,
      `docker network rm ${NET} 2>/dev/null || true`,
    ];
    const out: string[] = [];
    for (const c of cmds) {
      const r = await ssh(c);
      out.push(`${c} -> exit=${r.exitCode}`);
    }
    recordStep("pre-cleanup", "ok", t0, timer, out);
    console.log("pre-cleanup done");
  }

  // ── Step 1: network + MinIO ──────────────────────────────────────────────
  {
    const { t0, timer } = stepStart("start-minio");
    const net = await ssh(`docker network create ${NET} 2>/dev/null || true`);
    const minioRun = await ssh(
      `mkdir -p ${POC}/minio && ` +
        `docker run -d --name ${MINIO_NAME} --network ${NET} ` +
        `-p 9000:9000 ` +
        `-e MINIO_ROOT_USER=${MINIO_ACCESS} -e MINIO_ROOT_PASSWORD=${MINIO_SECRET} ` +
        `-v ${POC}/minio:/data ` +
        `${MINIO_IMAGE} server /data`,
    );
    console.log("minio start:", minioRun.stdout, minioRun.stderr);
    // poll MinIO health from Windows
    const health = await retry("minio-health", 15, 1000, async () => {
      const res = await fetch(`${HOST_ENDPOINT}/minio/health/live`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`MinIO health=${res.status}`);
      return "live";
    });
    recordStep("start-minio", "ok", t0, timer, {
      network_create: net.stdout,
      minio_run_stdout: minioRun.stdout,
      minio_run_stderr: minioRun.stderr,
      health,
    });
    console.log("MinIO healthy");
  }

  // ── S3 clients ───────────────────────────────────────────────────────────
  const s3Presign = new S3Client({
    endpoint: PRESIGN_ENDPOINT,
    region: "us-east-1",
    accessKeyId: MINIO_ACCESS,
    secretAccessKey: MINIO_SECRET,
  });
  const s3Host = new S3Client({
    endpoint: HOST_ENDPOINT,
    region: "us-east-1",
    accessKeyId: MINIO_ACCESS,
    secretAccessKey: MINIO_SECRET,
  });

  // create bucket
  {
    const { t0, timer } = stepStart("create-bucket");
    try {
      await s3Host.putBucket(BUCKET);
      recordStep("create-bucket", "ok", t0, timer, { bucket: BUCKET });
      console.log("bucket ready");
    } catch (e) {
      recordStep("create-bucket", "fail", t0, timer, { error: String(e) });
      throw e;
    }
  }

  // ── Step 2: start target sandbox ─────────────────────────────────────────
  {
    const { t0, timer } = stepStart("start-target");
    const run = await ssh(`docker run -d --name ${TARGET_NAME} --network ${NET} ${SANDBOX_IMAGE}`);
    console.log("target start:", run.stdout, run.stderr);
    // poll daemon /api/ping via docker exec
    const ping = await retry("target-ping", 15, 1500, async () => {
      const r = await ssh(
        `docker exec ${TARGET_NAME} sh -c 'curl -sf http://127.0.0.1:3000/api/ping'`,
      );
      if (r.exitCode !== 0) throw new Error(`ping exit=${r.exitCode} stderr=${r.stderr}`);
      return r.stdout;
    });
    recordStep("start-target", "ok", t0, timer, {
      run_stdout: run.stdout,
      run_stderr: run.stderr,
      ping,
    });
    console.log("target daemon ping:", ping);
  }

  // ── Step 3: create session + 10 marker files ─────────────────────────────
  const markers: { path: string; content: string }[] = [];
  const markerNames = [
    "alpha.txt",
    "bravo.txt",
    "charlie.txt",
    "delta.txt",
    "echo.txt",
    "nested/deep/foxtrot.txt",
    "golf.txt",
    "hotel.txt",
    "india.txt",
    "juliet.txt",
  ];
  for (let i = 0; i < markerNames.length; i++) {
    markers.push({
      path: `/tmp/payload/${markerNames[i]}`,
      content: `marker-${i + 1}-${randomUUID()}\n`,
    });
  }

  let sessionId: string | null = null;
  {
    const { t0, timer } = stepStart("create-session");
    const r = await ssh(
      `docker exec ${TARGET_NAME} sh -c 'curl -sf -X POST http://127.0.0.1:3000/api/session/create -H "Content-Type: application/json" -d "{}"'`,
    );
    let parsed: any = null;
    try {
      parsed = JSON.parse(r.stdout);
    } catch {
      /* not JSON */
    }
    sessionId = parsed?.data?.id ?? parsed?.id ?? parsed?.sessionId ?? null;
    recordStep("create-session", r.exitCode === 0 ? "ok" : "fail", t0, timer, {
      stdout: r.stdout,
      stderr: r.stderr,
      exitCode: r.exitCode,
      sessionId,
    });
    console.log("session:", r.stdout);
  }

  const writes: { path: string; status: string; exitCode: number }[] = [];
  {
    const { t0, timer } = stepStart("write-markers");
    for (const m of markers) {
      // POST /api/write {path, content, sessionId, encoding}
      const body = JSON.stringify({
        path: m.path,
        content: m.content,
        sessionId: sessionId ?? "p2-probe",
        encoding: "utf8",
      });
      // Use docker cp to get the JSON body into the container, then curl -d @file
      // This avoids stdin-pipe complexity and quoting issues with ssh+docker exec.
      const containerFile = `/tmp/p2-write-body.json`;
      await ssh(`printf '%s' '${body.replace(/'/g, "'\\''")}' > ${POC}/p2-write-body.json`);
      await ssh(`docker cp ${POC}/p2-write-body.json ${TARGET_NAME}:${containerFile}`);
      const r = await ssh(
        `docker exec ${TARGET_NAME} sh -c 'curl -sf -X POST http://127.0.0.1:3000/api/write -H "Content-Type: application/json" -d @${containerFile}'`,
      );
      writes.push({ path: m.path, status: r.exitCode === 0 ? "ok" : "fail", exitCode: r.exitCode });
    }
    recordStep("write-markers", writes.every((w) => w.status === "ok") ? "ok" : "fail", t0, timer, {
      writes,
    });
    console.log(
      `wrote ${writes.length} markers, all ok:`,
      writes.every((w) => w.status === "ok"),
    );
  }

  // ── Step 4: POST /api/backup/create ──────────────────────────────────────
  let backupResponseRaw = "";
  let backupResponseJson: any = null;
  let reportedSizeBytes = 0;
  {
    const { t0, timer } = stepStart("backup-create");
    const reqBody = JSON.stringify({
      dir: "/tmp/payload",
      archivePath: "/var/backups/probe.sqsh",
      gitignore: false,
      excludes: [],
      sessionId: sessionId ?? "p2-probe",
    });
    // Same docker-cp approach for the backup request body
    const containerFile = `/tmp/p2-backup-req.json`;
    await ssh(`printf '%s' '${reqBody.replace(/'/g, "'\\''")}' > ${POC}/p2-backup-req.json`);
    await ssh(`docker cp ${POC}/p2-backup-req.json ${TARGET_NAME}:${containerFile}`);
    const r = await ssh(
      `docker exec ${TARGET_NAME} sh -c 'curl -sf -X POST http://127.0.0.1:3000/api/backup/create -H "Content-Type: application/json" -d @${containerFile}'`,
    );
    backupResponseRaw = r.stdout;
    try {
      backupResponseJson = JSON.parse(r.stdout);
      reportedSizeBytes = Number(backupResponseJson?.sizeBytes ?? 0);
    } catch {
      backupResponseJson = { _parse_error: true, raw: r.stdout };
    }
    recordStep(
      "backup-create",
      r.exitCode === 0 && reportedSizeBytes > 0 ? "ok" : "fail",
      t0,
      timer,
      {
        exitCode: r.exitCode,
        stderr: r.stderr,
        response_raw: backupResponseRaw,
        response_json: backupResponseJson,
        reportedSizeBytes,
      },
    );
    console.log("backup/create:", backupResponseRaw);
  }

  if (reportedSizeBytes <= 0) {
    console.error("FATAL: backup/create did not return a sizeBytes; aborting chain");
    await cleanupAll();
    report.finalStatus = "BLOCKED";
    report.blockReason = "backup/create response missing sizeBytes";
    report.steps = steps;
    await writeOutputs();
    return;
  }

  // ── Step 5: presign PUT data.sqsh (host.docker.internal endpoint) ────────
  let presignedPutData = "";
  {
    const { t0, timer } = stepStart("presign-put-data");
    try {
      presignedPutData = await s3Presign.presign("PUT", BUCKET, dataKey, 900);
      recordStep("presign-put-data", "ok", t0, timer, {
        key: dataKey,
        url_redacted: redactUrl(presignedPutData),
      });
      console.log("presigned PUT data (redacted):", redactUrl(presignedPutData));
    } catch (e) {
      recordStep("presign-put-data", "fail", t0, timer, { error: String(e) });
      await cleanupAll();
      report.finalStatus = "BLOCKED";
      report.steps = steps;
      await writeOutputs();
      return;
    }
  }

  // ── Step 5b: upload via container-side curl (verbatim spec flags) ────────
  {
    const { t0, timer } = stepStart("curl-put-data");
    // Write the presigned URL to a file on the Mac, docker cp into the container,
    // then curl reads the URL from the file. Avoids stdin-pipe fragility across
    // ssh + docker exec.
    const urlFile = `${POC}/p2-put-url.txt`;
    await ssh(`printf '%s' '${presignedPutData.replace(/'/g, "'\\''")}' > ${urlFile}`);
    await ssh(`docker cp ${urlFile} ${TARGET_NAME}:/tmp/p2-put-url.txt`);
    // curl flags verbatim from spec §2.2 createBackup row ③
    const r = await ssh(
      `docker exec ${TARGET_NAME} sh -c 'URL=$(cat /tmp/p2-put-url.txt); curl -sSf -X PUT -H "Content-Type: application/octet-stream" --connect-timeout 10 --max-time 1800 --retry 2 --retry-max-time 60 -T /var/backups/probe.sqsh "$URL"'`,
    );
    recordStep("curl-put-data", r.exitCode === 0 ? "ok" : "fail", t0, timer, {
      exitCode: r.exitCode,
      stderr: r.stderr,
      stdout: r.stdout.slice(0, 500),
    });
    console.log("curl PUT data exit:", r.exitCode, "stderr:", r.stderr.slice(0, 200));
    if (r.exitCode !== 0) {
      await cleanupAll();
      report.finalStatus = "BLOCKED";
      report.steps = steps;
      await writeOutputs();
      return;
    }
  }

  // ── Step 6: headObject from Windows (host-side) ──────────────────────────
  let headSize = 0;
  let headStatus = 0;
  {
    const { t0, timer } = stepStart("head-data");
    try {
      const res = await s3Host.headObject(BUCKET, dataKey);
      headStatus = res.status;
      const cl = res.headers.get("content-length");
      headSize = cl ? Number(cl) : 0;
      recordStep("head-data", res.ok ? "ok" : "fail", t0, timer, {
        httpStatus: res.status,
        contentLength: headSize,
      });
      console.log("head data:", res.status, "size=", headSize);
    } catch (e) {
      recordStep("head-data", "fail", t0, timer, { error: String(e) });
    }
  }
  report.sizeFidelity = {
    reportedSizeBytes,
    headSize,
    equal: reportedSizeBytes === headSize,
  };

  // ── Step 7: meta.json PUT (provider-side direct putObject) ───────────────
  // spec §2.3 createBackup step ⑤ is provider doing put(metaKey, {...})
  // i.e. the provider uploads meta.json directly via S3Client, NOT via
  // container curl + presigned URL. We exercise that path here.
  const meta = {
    id: backupUuid,
    dir: "/tmp/payload",
    name: null,
    sizeBytes: reportedSizeBytes,
    ttl: null,
    createdAt: nowIso(),
  };
  {
    const { t0, timer } = stepStart("put-meta");
    try {
      const body = JSON.stringify(meta);
      const r = await s3Host.putObject(BUCKET, metaKey, body, {
        contentType: "application/json",
      });
      recordStep("put-meta", "ok", t0, timer, {
        key: metaKey,
        etag: r.etag,
        method: "s3Host.putObject (provider-direct, not presign+curl)",
        fidelityNote:
          "spec §2.3 step ⑤ is provider-side put(metaKey, {...}). In self-host this maps to S3Client.putObject, NOT presigned-url+curl. This differs from data.sqsh which IS presign+curl.",
      });
      console.log("meta put ok, etag:", r.etag);
    } catch (e) {
      recordStep("put-meta", "fail", t0, timer, { error: String(e) });
    }
  }

  // ── Step 8: restore on fresh container ───────────────────────────────────
  {
    const { t0, timer } = stepStart("start-restore");
    const run = await ssh(`docker run -d --name ${RESTORE_NAME} --network ${NET} ${SANDBOX_IMAGE}`);
    const ping = await retry("restore-ping", 15, 1500, async () => {
      const r = await ssh(
        `docker exec ${RESTORE_NAME} sh -c 'curl -sf http://127.0.0.1:3000/api/ping'`,
      );
      if (r.exitCode !== 0) throw new Error(`restore ping exit=${r.exitCode}`);
      return r.stdout;
    });
    recordStep("start-restore", "ok", t0, timer, { run_stdout: run.stdout, ping });
    console.log("restore container up");
  }

  // presign GET data.sqsh (host.docker.internal endpoint)
  let presignedGetData = "";
  {
    const { t0, timer } = stepStart("presign-get-data");
    try {
      presignedGetData = await s3Presign.presign("GET", BUCKET, dataKey, 900);
      recordStep("presign-get-data", "ok", t0, timer, {
        url_redacted: redactUrl(presignedGetData),
      });
    } catch (e) {
      recordStep("presign-get-data", "fail", t0, timer, { error: String(e) });
    }
  }

  // curl GET inside restore container → /tmp/b.sqsh
  {
    const { t0, timer } = stepStart("curl-get-data");
    const urlFile = `${POC}/p2-get-url.txt`;
    await ssh(`printf '%s' '${presignedGetData.replace(/'/g, "'\\''")}' > ${urlFile}`);
    await ssh(`docker cp ${urlFile} ${RESTORE_NAME}:/tmp/p2-get-url.txt`);
    const r = await ssh(
      `docker exec ${RESTORE_NAME} sh -c 'URL=$(cat /tmp/p2-get-url.txt); curl -sSf "$URL" -o /tmp/b.sqsh'`,
    );
    recordStep("curl-get-data", r.exitCode === 0 ? "ok" : "fail", t0, timer, {
      exitCode: r.exitCode,
      stderr: r.stderr,
    });
    console.log("curl GET data exit:", r.exitCode);
  }

  // unsquashfs -f -d /tmp/restored /tmp/b.sqsh
  {
    const { t0, timer } = stepStart("unsquashfs");
    const r = await ssh(
      `docker exec ${RESTORE_NAME} sh -c '/usr/bin/unsquashfs -f -d /tmp/restored /tmp/b.sqsh'`,
    );
    recordStep("unsquashfs", r.exitCode === 0 ? "ok" : "fail", t0, timer, {
      exitCode: r.exitCode,
      stdout: r.stdout.slice(0, 1000),
      stderr: r.stderr.slice(0, 500),
    });
    console.log("unsquashfs exit:", r.exitCode);
  }

  // ── Step 8b: compare original markers vs restored ────────────────────────
  // squashfs stores paths relative to the source dir. When daemon archives
  // /tmp/payload, files are stored as "alpha.txt", "nested/deep/foxtrot.txt".
  // unsquashfs -d /tmp/restored then extracts to /tmp/restored/alpha.txt etc.
  const originalRelPaths = markers.map((m) => m.path.replace(/^\/tmp\/payload\//u, "")).sort();

  // Hash the original files INSIDE the target container (pre-backup snapshot).
  // This avoids Windows-vs-Linux hash tool discrepancies.
  let expectedShasByRel: Map<string, string> = new Map();
  {
    const { t0, timer } = stepStart("hash-originals");
    const shaScript = markers.map((m) => `sha256sum '${m.path}'`).join(" ; ");
    const r = await ssh(`docker exec ${TARGET_NAME} sh -c '${shaScript}'`);
    for (const line of r.stdout.split("\n").filter(Boolean)) {
      const [sha, file] = line.split(/\s+/u);
      if (!sha || !file) continue;
      const rel = file.replace(/^\/tmp\/payload\//u, "");
      expectedShasByRel.set(rel, sha);
    }
    recordStep("hash-originals", r.exitCode === 0 ? "ok" : "fail", t0, timer, {
      count: expectedShasByRel.size,
    });
    console.log(`hashed ${expectedShasByRel.size} original files inside target container`);
  }

  // list restored paths inside the container (under /tmp/restored)
  let restoredRelPaths: string[] = [];
  let shaResults: { path: string; expected: string; actual: string; match: boolean }[] = [];
  {
    const { t0, timer } = stepStart("compare-restored");
    const list = await ssh(`docker exec ${RESTORE_NAME} sh -c 'find /tmp/restored -type f | sort'`);
    const listedRaw = list.stdout.split("\n").filter(Boolean);
    restoredRelPaths = listedRaw.map((p) => p.replace(/^\/tmp\/restored\//u, ""));
    restoredRelPaths.sort();

    // sha256sum all restored files inside the restore container
    const shaScript = restoredRelPaths.map((rel) => `sha256sum '/tmp/restored/${rel}'`).join(" ; ");
    const shaList = await ssh(`docker exec ${RESTORE_NAME} sh -c '${shaScript}'`);
    const actualByRel = new Map<string, string>();
    for (const line of shaList.stdout.split("\n").filter(Boolean)) {
      const [sha, file] = line.split(/\s+/u);
      if (!sha || !file) continue;
      const rel = file.replace(/^\/tmp\/restored\//u, "");
      actualByRel.set(rel, sha);
    }

    for (const rel of originalRelPaths) {
      const expected = expectedShasByRel.get(rel) ?? "<no-original-hash>";
      const actual = actualByRel.get(rel) ?? "<missing>";
      shaResults.push({ path: rel, expected, actual, match: expected === actual });
    }

    const missing = originalRelPaths.filter((p) => !restoredRelPaths.includes(p));
    const extra = restoredRelPaths.filter((p) => !originalRelPaths.includes(p));
    const pathMatch = missing.length === 0 && extra.length === 0;
    const shaMatch = shaResults.every((r) => r.match);
    recordStep("compare-restored", pathMatch && shaMatch ? "ok" : "fail", t0, timer, {
      originalRelPaths,
      restoredRelPaths,
      missing,
      extra,
      pathMatch,
      shaPerFile: shaResults,
      shaMatch,
    });
    console.log(`path match: ${pathMatch}, sha match: ${shaMatch}`);
  }

  // ── Step 9: cleanup /var/backups/probe.sqsh via /api/execute ─────────────
  {
    const { t0, timer } = stepStart("cleanup-archive");
    const reqBody = JSON.stringify({
      command: "rm -f /var/backups/probe.sqsh",
      sessionId: sessionId ?? "p2-probe",
    });
    // docker cp the body into the container, then curl from inside
    const containerFile = `/tmp/p2-exec.json`;
    await ssh(`printf '%s' '${reqBody.replace(/'/g, "'\\''")}' > ${POC}/p2-exec.json`);
    await ssh(`docker cp ${POC}/p2-exec.json ${TARGET_NAME}:${containerFile}`);
    const r = await ssh(
      `docker exec ${TARGET_NAME} sh -c 'curl -sf -X POST http://127.0.0.1:3000/api/execute -H "Content-Type: application/json" -d @${containerFile}'`,
    );
    recordStep("cleanup-archive", r.exitCode === 0 ? "ok" : "fail", t0, timer, {
      exitCode: r.exitCode,
      stdout: r.stdout.slice(0, 500),
      stderr: r.stderr.slice(0, 200),
    });
  }

  // ── Step 9b: full container teardown ─────────────────────────────────────
  await cleanupAll();

  // ── Final verdict ────────────────────────────────────────────────────────
  const sizeOk = reportedSizeBytes === headSize;
  const pathOk =
    shaResults.length > 0 && steps.find((s) => s.name === "compare-restored")?.status === "ok";
  report.finalStatus = sizeOk && pathOk ? "DONE" : "DONE_WITH_CONCERNS";
  report.verdict =
    sizeOk && pathOk
      ? "CONFIRMED"
      : {
          sizeFidelity: sizeOk ? "ok" : "MISMATCH",
          pathFidelity: pathOk ? "ok" : "MISMATCH",
        };
  report.steps = steps;

  console.log("\n=== FINAL REPORT ===");
  console.log(JSON.stringify(report, null, 2));
  await writeOutputs();
}

async function cleanupAll() {
  console.log("tearing down mosoo-p2-* containers...");
  const names = [MINIO_NAME, TARGET_NAME, RESTORE_NAME];
  for (const n of names) {
    await ssh(`docker rm -f ${n} 2>/dev/null || true`);
  }
  await ssh(`docker network rm ${NET} 2>/dev/null || true`);
  console.log("teardown done; data dir under /Users/vbot/workspace/mosoo-poc/minio retained");
}

async function writeOutputs() {
  // redact before writing
  const redacted = JSON.parse(redactRecord(JSON.stringify(report)) as string);
  const pretty = JSON.stringify(redacted, null, 2);
  // Repo root (probe lives at apps/selfhost/probes/, go up 3 levels)
  const repoRoot = new URL("../../..", import.meta.url).pathname.replace(/^\/([A-Z]):/u, "$1:");
  const localPath = `${repoRoot}docs/superpowers/specs/evidence/p2-report.json`;
  await Bun.write(localPath, pretty);
  console.log(`wrote ${localPath}`);

  // scp to Mac
  const macPath = `${POC}/p2-report.json`;
  const cpProc = Bun.spawn(["scp", ...SSH_ARGS, localPath, `${HOST}:${macPath}`], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: SPAWN_ENV,
  });
  const [so, se, ex] = await Promise.all([
    new Response(cpProc.stdout).text(),
    new Response(cpProc.stderr).text(),
    cpProc.exited,
  ]);
  console.log(`scp to ${macPath}: exit=${ex}`, so, se);
}

await main().catch(async (e) => {
  console.error("FATAL:", e);
  await cleanupAll();
  report.finalStatus = "BLOCKED";
  report.error = String(e);
  report.steps = steps;
  await writeOutputs();
  process.exit(1);
});
