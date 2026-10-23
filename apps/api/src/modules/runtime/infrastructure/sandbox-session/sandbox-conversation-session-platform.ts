import { discardPromiseResult } from "@mosoo/effects";
import type { SandboxBackupId, SandboxSessionId } from "@mosoo/id";

import { withDisposedRpcResult } from "../../../../platform/cloudflare/rpc-disposal";
import { quoteShellArg } from "../../../../shared/shell";
import { getRuntimeSessionOutputDirectory } from "../driver-instance/runtime-session-outputs";
import { getParentDirectory } from "../runtime-sandbox-provisioning/runtime-sandbox-provisioning.paths";
import { decodeSandboxBackupIdForPlatform } from "../sandbox-backup-id";
import type { ExecutionSessionHandle, SandboxHandle } from "../sandbox-handles";

interface SandboxConversationDirectoryBackup {
  readonly dir: string;
  readonly id: SandboxBackupId;
}

function isSessionAlreadyExistsError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "SessionAlreadyExistsError" ||
      error.message.includes("SessionAlreadyExistsError") ||
      (error.message.startsWith("Session '") && error.message.includes("' already exists")))
  );
}

export async function sandboxConversationDirectoryHasContent(
  sandbox: SandboxHandle,
  cwd: string,
): Promise<boolean> {
  const command = `test -d ${quoteShellArg(cwd)} && find ${quoteShellArg(cwd)} -mindepth 1 -maxdepth 1 -print -quit | grep -q .`;

  return withDisposedRpcResult(
    sandbox.exec(`sh -lc ${quoteShellArg(command)}`),
    (result) => result.success && result.exitCode === 0,
  );
}

export async function restoreSandboxConversationDirectoryBackup(
  sandbox: SandboxHandle,
  input: {
    readonly backup: SandboxConversationDirectoryBackup;
    readonly localBucket: boolean;
  },
): Promise<void> {
  await sandbox.mkdir(getParentDirectory(input.backup.dir), { recursive: true });
  await withDisposedRpcResult(
    sandbox.restoreBackup({
      dir: input.backup.dir,
      id: decodeSandboxBackupIdForPlatform(input.backup.id),
      localBucket: input.localBucket,
    }),
    discardPromiseResult,
  );
}

export async function prepareSandboxConversationDirectories(input: {
  readonly cwd: string;
  readonly sandbox: SandboxHandle;
}): Promise<void> {
  await input.sandbox.mkdir(input.cwd, { recursive: true });
  await input.sandbox.mkdir(getRuntimeSessionOutputDirectory(input.cwd), { recursive: true });
}

// R-P2-50 — the ONLY sanctioned continuation attach. A provider getSession hit is warm truth;
// a miss goes through create, which is daemon-attach-truth-by-construction: on self-host the
// handle ADOPTS a daemon-409 (the session exists) and returns the view here, while the
// text-predicate catch below is the CF-SDK prewarm-race leg. If even the create says the id is
// taken yet the provider still cannot attach, FAIL EXPLICITLY (SPEC.md:56): fabricating or
// returning a stale/undefined view would run process/start without the session context — the
// PoC probe showed the daemon answers those silently, i.e. wrong-cwd execution.
export async function attachOrAdoptSandboxSession(input: {
  readonly sandbox: SandboxHandle;
  readonly sandboxSessionId: SandboxSessionId;
  readonly cwd: string;
}): Promise<ExecutionSessionHandle> {
  const existing = await input.sandbox.getSession(input.sandboxSessionId);
  if (existing !== undefined) return existing;
  try {
    return await input.sandbox.createSession({
      cwd: input.cwd,
      id: input.sandboxSessionId,
    });
  } catch (error) {
    // Prewarm and dispatch can both create the first execution session id (CF SDK surfaces it
    // as text; the self-host handle never throws on the daemon 409 — it adopts).
    if (!isSessionAlreadyExistsError(error)) {
      throw error;
    }
  }
  const attached = await input.sandbox.getSession(input.sandboxSessionId);
  if (attached === undefined) {
    throw new Error(`sandbox session ${input.sandboxSessionId} could not be attached`);
  }
  return attached;
}

export async function openSandboxConversationSession(input: {
  readonly sandboxSessionId: SandboxSessionId;
  readonly cwd: string;
  readonly sandbox: SandboxHandle;
  readonly shouldCreate: boolean;
}): Promise<ExecutionSessionHandle> {
  if (input.shouldCreate) {
    try {
      return await input.sandbox.createSession({
        cwd: input.cwd,
        id: input.sandboxSessionId,
      });
    } catch (error) {
      // Prewarm and dispatch can both create the first execution session id.
      if (!isSessionAlreadyExistsError(error)) {
        throw error;
      }
    }
  }

  // R-P2-50: both legs converge on attach-or-adopt — the pre-fix tail returned a possibly
  // undefined getSession() typed as a live session (RUN-5's `undefined.exec` TypeError).
  return attachOrAdoptSandboxSession(input);
}
