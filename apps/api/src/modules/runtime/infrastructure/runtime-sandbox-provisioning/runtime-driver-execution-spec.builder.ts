import type { NativeCheckpoint } from "@mosoo/agent-driver/boot";
import type { DriverNativeRuntimeRef } from "@mosoo/agent-driver/runtime";
import { parsePlatformId } from "@mosoo/id";
import type {
  CredentialId,
  DriverInstanceId,
  McpServerId,
  SessionRunId,
  SkillSnapshotId,
} from "@mosoo/id";

import { appendRuntimeArtifactContextToPrompt } from "../../application/session-artifacts/session-artifact-prompt.service";
import type {
  DriverBootMcpServer,
  DriverExecutionSpec,
  DriverProfileConfig,
  DriverResolvedMcpServer,
  DriverResolvedSkill,
  DriverSkillCatalogEntry,
} from "../../domain/driver-snapshot";
import { RUNTIME_ACTION_TOKEN_TTL_MS, RUNTIME_RUN_RETENTION_MS } from "../../domain/runtime-config";
import {
  getRuntimeDriverMcpProxyPath,
  getRuntimeDriverSkillPackagePath,
} from "../../domain/runtime-driver-routes";
import type { DriverInstanceMcpGrantRecord } from "../driver-instance/mcp-grants.repository";
import { createRuntimeActionToken } from "../runtime-boot-token";
import type { RuntimeActionTokenBindings } from "../runtime-boot-token";
import { listAdditionalDirectories } from "./runtime-sandbox-provisioning.paths";
import { buildVendorProxyEnvVars } from "./runtime-vendor-proxy-env.builder";

interface RuntimeActionUrlContext {
  bindings: RuntimeExecutionSpecBindings;
  driverInstanceId: DriverInstanceId;
  requestUrl: string;
}

export type RuntimeExecutionSpecBindings = RuntimeActionTokenBindings;

export function toDriverInstanceMcpGrantRecord(
  server: DriverResolvedMcpServer,
): DriverInstanceMcpGrantRecord {
  const canManageCredential =
    server.authorizationState === "active" &&
    server.authType === "oauth" &&
    "credentialId" in server;

  return {
    authType: server.authType,
    authorizationState: server.authorizationState,
    canInvalidate: canManageCredential,
    canRefresh: canManageCredential,
    credentialId:
      "credentialId" in server
        ? parsePlatformId<CredentialId>(server.credentialId, "MCP credential id")
        : null,
    projectId: server.projectId,
    serverId: parsePlatformId<McpServerId>(server.serverId, "MCP server id"),
  };
}

function getRuntimeMcpProxyUrl(requestUrl: string, serverId: McpServerId): string {
  const url = new URL(requestUrl);
  url.pathname = getRuntimeDriverMcpProxyPath(serverId);
  url.search = "";
  return url.toString();
}

async function withRuntimeMcpProxy(
  context: RuntimeActionUrlContext,
  server: DriverResolvedMcpServer,
): Promise<DriverBootMcpServer> {
  const serverId = parsePlatformId<McpServerId>(server.serverId, "MCP server id");

  if (server.authorizationState !== "active" || !("credentialId" in server)) {
    return {
      authType: server.authType,
      authorizationState: server.authorizationState,
      credentialScope: server.credentialScope,
      credentialStatus: server.credentialStatus,
      name: server.name,
      projectId: server.projectId,
      serverId,
      subjectLabel: server.subjectLabel ?? null,
    };
  }

  const credentialId = parsePlatformId<CredentialId>(server.credentialId, "MCP credential id");

  return {
    authType: server.authType,
    authorizationState: "active",
    credentialId,
    credentialScope: server.credentialScope,
    credentialStatus: "active",
    name: server.name,
    projectId: server.projectId,
    proxyGrantId: await createRuntimeActionToken(context.bindings, {
      action: "mcp_proxy",
      driverInstanceId: context.driverInstanceId,
      expiresAt: Date.now() + RUNTIME_RUN_RETENTION_MS,
      resourceId: serverId,
    }),
    proxyUrl: getRuntimeMcpProxyUrl(context.requestUrl, serverId),
    serverId,
    subjectLabel: server.subjectLabel ?? null,
  };
}

async function toRuntimeSkillDownloadUrl(
  context: RuntimeActionUrlContext,
  snapshotId: SkillSnapshotId,
): Promise<string> {
  const url = new URL(context.requestUrl);
  url.pathname = getRuntimeDriverSkillPackagePath(snapshotId);
  url.search = "";
  url.searchParams.set(
    "grant",
    await createRuntimeActionToken(context.bindings, {
      action: "skill_snapshot",
      driverInstanceId: context.driverInstanceId,
      expiresAt: Date.now() + RUNTIME_ACTION_TOKEN_TTL_MS,
      resourceId: snapshotId,
    }),
  );
  return url.toString();
}

async function toRuntimeResolvedSkill(
  context: RuntimeActionUrlContext,
  skill: Omit<DriverResolvedSkill, "downloadUrl">,
): Promise<DriverResolvedSkill> {
  if (skill.snapshotId === undefined || skill.snapshotId === null || skill.snapshotId === "") {
    return {
      ...skill,
      downloadUrl: "https://invalid.local/tombstone.skill",
    };
  }

  const snapshotId = parsePlatformId<SkillSnapshotId>(skill.snapshotId, "skill snapshot id");

  return {
    ...skill,
    downloadUrl: await toRuntimeSkillDownloadUrl(context, snapshotId),
  };
}

export async function buildExecutionSpec(
  bindings: RuntimeExecutionSpecBindings,
  input: {
    builtInTools: DriverExecutionSpec["builtInTools"];
    driverGeneration: number;
    driverInstanceId: DriverInstanceId;
    profile: DriverProfileConfig;
    requestUrl: string;
    resolvedMcpServers: DriverResolvedMcpServer[];
    nativeResumeRef?: DriverNativeRuntimeRef | null;
    nativeCheckpoint?: NativeCheckpoint | null;
    resolvedSkillCatalog: DriverSkillCatalogEntry[];
    resolvedSkills: Omit<DriverResolvedSkill, "downloadUrl">[];
    sessionRunId?: SessionRunId | null;
  },
): Promise<DriverExecutionSpec> {
  const organizationPath = input.profile.session.sessionOrganizationPath;
  const actionUrlContext: RuntimeActionUrlContext = {
    bindings,
    driverInstanceId: input.driverInstanceId,
    requestUrl: input.requestUrl,
  };
  const [mcpServers, skills, vendorProxyEnvVars] = await Promise.all([
    Promise.all(
      input.resolvedMcpServers.map(async (server) => withRuntimeMcpProxy(actionUrlContext, server)),
    ),
    Promise.all(
      input.resolvedSkills.map(async (skill) => toRuntimeResolvedSkill(actionUrlContext, skill)),
    ),
    buildVendorProxyEnvVars({
      bindings,
      driverGeneration: input.driverGeneration,
      driverInstanceId: input.driverInstanceId,
      profile: input.profile,
      requestUrl: input.requestUrl,
    }),
  ]);

  return {
    builtInTools: input.builtInTools,
    configRevision: {
      ...input.profile.configRevision,
      runId: input.sessionRunId ?? null,
    },
    environment: {
      paths: input.profile.environmentArtifact?.paths ?? {
        executable: [],
        node: [],
        python: [],
      },
      variables: {
        ...input.profile.envVars,
        ...vendorProxyEnvVars,
      },
    },
    model: input.profile.model,
    permissionPolicy: "full_access",
    profilePrompt: appendRuntimeArtifactContextToPrompt(input.profile.prompt),
    provider: input.profile.provider,
    providerOptions: input.profile.providerOptions,
    session: {
      // R-P2-47 (live RUN-2, driver exit 1 "Runtime pi does not support additional
      // directories") + R-P3-ADDDIRS (live opencode chat, driver exit 1 "ACP agent does not
      // advertise additionalDirectories support"): pi hard-throws on ANY entry (apps/driver
      // provider-registry.ts:96-98) and the acp-fallback runtime (opencode) hard-throws the
      // same way whenever its agent does not advertise the capability
      // (acp-session-setup.ts:82-84) — which upstream's own live contract test pins for the
      // opencode version we run (apps/driver tests/opencode-acp-contract.test.ts:175-177,
      // 1.18.25). Both runtimes' ACP layer treats length-0 as "omit the key", so they send
      // []. Remaining runtimes keep the full list unchanged; the dirs themselves still exist
      // for every runtime — the mkdir leg ensureProvisioningDirectories
      // (runtime-driver-files.service.ts) is deliberately untouched, and cwd stays the
      // session organization path, where uploaded files and artifacts live.
      additionalDirectories:
        input.profile.runtimeId === "pi" || input.profile.runtimeId === "acp-fallback"
          ? []
          : listAdditionalDirectories(input.profile),
      context: {
        sandboxSessionId: input.profile.session.sandboxSessionId,
        homePath: input.profile.session.homePath,
        origin: input.profile.session.origin,
        sandboxId: input.profile.sandbox.id,
        sandboxSubjectId: input.profile.configRevision.sessionId,
        sandboxSubjectKind: "session",
        sessionOrganizationPath: organizationPath,
      },
      cwd: organizationPath,
      mcpServers,
      nativeResumeRef: input.nativeResumeRef ?? null,
      nativeCheckpoint: input.nativeCheckpoint ?? null,
      recoveryMessages: [],
    },
    skillCatalog: input.resolvedSkillCatalog,
    skills,
  };
}
