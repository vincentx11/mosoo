import {
  emailBridgeUrl,
  parseSelfHostConfig,
  sidecarUrl,
  type SelfHostConfig,
} from "@mosoo/selfhost/config";
import { SelfHostD1Database } from "@mosoo/selfhost/d1/client";
import { QueueDeliveryEngine, type QueueMessageLike } from "@mosoo/selfhost/queue/engine";
import { createR2BucketLike, S3Client, type R2BucketLike } from "@mosoo/selfhost/r2";

import type { ApiCommandMessage } from "../../modules/api-command/application/api-command-message";
import {
  processApiCommandDeadLetterMessage,
  processApiCommandMessage,
} from "../../modules/api-command/application/api-command-processor";
import type { ApiBindings } from "../cloudflare/worker-types";
import { DockerSandboxHandle } from "./sandbox/handle";

interface SharedAdapters {
  db: SelfHostD1Database;
  engine: QueueDeliveryEngine;
  fileBucket: R2BucketLike;
  backupBucket: R2BucketLike;
  // The overlaid env the deliver closure routes through. Set by withSelfHostAdapters
  // on each call (first-write-wins); the deliver closure reads it at call time.
  // env is per-isolate stable in workerd — the first overlaid env we see serves
  // every deliver() call within the same isolate. Default is on; tests set
  // queue.deliveryEnabled=false explicitly when they need pending-state assertions.
  routeEnv: { current: ApiBindings | undefined };
}

const cache = new Map<string, SharedAdapters>();

function sharedAdapters(config: SelfHostConfig): SharedAdapters {
  const key = JSON.stringify(config);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const db = new SelfHostD1Database({ url: sidecarUrl(config), token: config.internalToken });

  const s3 = new S3Client({
    endpoint: config.objectStorage.endpoint,
    region: config.objectStorage.region,
    accessKeyId: config.objectStorage.accessKeyId,
    secretAccessKey: config.objectStorage.secretAccessKey,
  });
  const fileBucket = createR2BucketLike(s3, config.objectStorage.buckets.file);
  // spec §5.2: two physical buckets — BACKUP_BUCKET and SANDBOX_STATE_BUCKET share
  // the same underlying S3 bucket (config.objectStorage.buckets.backup).
  const backupBucket = createR2BucketLike(s3, config.objectStorage.buckets.backup);

  const routeEnv: { current: ApiBindings | undefined } = { current: undefined };

  const engine = new QueueDeliveryEngine({
    db,
    deliver: async (queueName: string, message: QueueMessageLike): Promise<void> => {
      const env = routeEnv.current;
      if (!env) {
        throw new Error("self-host queue route: overlaid env not yet captured");
      }
      const msg = message as unknown as Message<ApiCommandMessage>;
      if (queueName === "api-command" || queueName === "environment-artifact-build") {
        await processApiCommandMessage(env, msg);
        return;
      }
      if (queueName === "api-command-dlq") {
        await processApiCommandDeadLetterMessage(env, msg);
        return;
      }
    },
  });

  const adapters: SharedAdapters = { db, engine, fileBucket, backupBucket, routeEnv };
  cache.set(key, adapters);
  return adapters;
}

function makeQueueBinding(
  engine: QueueDeliveryEngine,
  queueName: string,
  // The scheduled/queue entries drive the overlay with the undefined ctx placeholder
  // (no Workers runtime there); the binding must tolerate it — see send().
  ctx: ExecutionContext | undefined,
  deliveryEnabled: boolean,
): unknown {
  return {
    // Q1 fix: Workers Queue.send returns `QueueSendResponse = { metadata:
    // { metrics: { backlogCount, backlogBytes, oldestMessageTimestamp? } } }`.
    // The self-host binding previously resolved void. No api caller reads the
    // return (api-command-ledger.ts:114 discards it), but the typed contract
    // requires the shape. We populate backlogCount/backlogBytes with 0 — a
    // truthful stand-in would require exposing the engine's DB for a live
    // query, which ruling R-P3-SHAPE-SCOPE bounds out of this fix pass.
    async send(message: unknown): Promise<{
      metadata: { metrics: { backlogCount: number; backlogBytes: number } };
    }> {
      const id = await engine.send(queueName, message);
      // Entries without a runtime ExecutionContext (the selfhost tick drives scheduled()/
      // queue consumption with the undefined placeholder — live-incident 2026-10-30: the
      // redrive's send threw `reading 'waitUntil'`, logged as a misleading
      // enqueue_deferred). No ctx means no immediate delivery: the row durably sits in
      // queue_delivery and the same tick's deliverDue sweep (or the next one) claims it —
      // the engine's claim CAS makes either path overlap-safe.
      if (deliveryEnabled && ctx !== undefined && ctx !== null)
        ctx.waitUntil(engine.deliverById(id));
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    },
    sendBatch(): never {
      throw new Error("self-host queue binding does not support batchSend");
    },
  };
}

function makeEmailBinding(config: SelfHostConfig): unknown {
  return {
    async send(message: unknown): Promise<void> {
      const response = await fetch(`${emailBridgeUrl(config)}/email`, {
        method: "POST",
        headers: {
          "x-mosoo-selfhost-token": config.internalToken,
          "content-type": "application/json",
        },
        body: JSON.stringify(message),
      });
      if (!response.ok) {
        throw new Error(`email bridge failed: ${await response.text()}`);
      }
    },
  };
}

export function withSelfHostAdapters(env: ApiBindings, ctx: ExecutionContext): ApiBindings {
  const raw = (env as { MOSOO_SELFHOST_CONFIG?: unknown })["MOSOO_SELFHOST_CONFIG"];
  const config = parseSelfHostConfig(raw);
  if (config === null) return env;
  const adapters = sharedAdapters(config);

  const overlaidEnv = {
    ...env,
    DB: adapters.db as unknown as D1Database,
    FILE_BUCKET: adapters.fileBucket as unknown as R2Bucket,
    BACKUP_BUCKET: adapters.backupBucket as unknown as R2Bucket,
    SANDBOX_STATE_BUCKET: adapters.backupBucket as unknown as R2Bucket,
    API_COMMAND_QUEUE: makeQueueBinding(
      adapters.engine,
      "api-command",
      ctx,
      config.queue.deliveryEnabled,
    ) as unknown as Queue<ApiCommandMessage>,
    ENVIRONMENT_ARTIFACT_BUILD_QUEUE: makeQueueBinding(
      adapters.engine,
      "environment-artifact-build",
      ctx,
      config.queue.deliveryEnabled,
    ) as unknown as Queue<ApiCommandMessage>,
    AUTH_EMAIL: makeEmailBinding(config) as unknown as SendEmail,
    // Ruling R-P2-12: a sandbox-less config must leave the overlaid env at its Plan-1 shape —
    // the key is spread conditionally, never set to undefined. The buckets record mirrors the
    // binding keys above verbatim (M4, task-10 review): BACKUP_BUCKET and SANDBOX_STATE_BUCKET
    // share the one backupBucket member (spec §5.2), so the handle's delete path and the state
    // store keep seeing the same physical bucket. The handle takes R2BucketLike directly — no
    // R2 cast needed (the casts above only satisfy the ApiBindings record).
    ...(config.sandbox !== undefined
      ? {
          runtimeSubjectHandleFactory: (runtimeSubjectId: string) =>
            new DockerSandboxHandle({
              sandboxId: runtimeSubjectId,
              cfg: config,
              buckets: {
                FILE_BUCKET: adapters.fileBucket,
                BACKUP_BUCKET: adapters.backupBucket,
                SANDBOX_STATE_BUCKET: adapters.backupBucket,
              },
            }),
        }
      : {}),
  } as ApiBindings;

  adapters.routeEnv.current ??= overlaidEnv;
  return overlaidEnv;
}

// R-P2-48: the runtime constructs Durable Objects with the RAW worker env, so the entry-point
// overlay never reaches DO code — env.DB stays undefined and every DB-bound DO path dies in
// getAppDatabase's WeakMap. Re-run the overlay at the DO constructor boundary, synthesizing an
// ExecutionContext from the DO state (passThroughOnException has no DO equivalent: a throwing
// DO handler just fails the caller's RPC). withSelfHostAdapters returns `env` unchanged when
// MOSOO_SELFHOST_CONFIG is absent, so the Cloudflare lane keeps its identity behavior.
// The state parameter is typed structurally to keep this module import-light.
export function withSelfHostAdaptersForDurableObject(
  state: Pick<DurableObjectState, "waitUntil">,
  env: ApiBindings,
): ApiBindings {
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => state.waitUntil(promise),
    passThroughOnException: () => {},
  } as ExecutionContext;
  return withSelfHostAdapters(env, ctx);
}

export function getQueueEngine(config: SelfHostConfig): QueueDeliveryEngine {
  return sharedAdapters(config).engine;
}
