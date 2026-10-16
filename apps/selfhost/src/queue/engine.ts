import type { SelfHostD1Database } from "../d1/client";

export interface QueueMessageLike {
  id: string;
  body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueDeliveryEngineOptions {
  db: SelfHostD1Database;
  deliver: (queueName: string, message: QueueMessageLike) => Promise<void>;
  now?: () => number;
  maxAttempts?: number;
  defaultRetryDelaySeconds?: number;
}

const DEFAULT_MAX_ATTEMPTS = 6;
const DEFAULT_RETRY_DELAY_SECONDS = 30;
const DEFAULT_DELIVER_DUE_LIMIT = 50;

const CLAIM_SQL = `UPDATE queue_delivery
   SET state = 'inflight', attempts = attempts + 1, updated_at = ?
 WHERE id = ? AND state IN ('pending','retry') AND visible_at <= ?
RETURNING id, queue_name AS queueName, payload, attempts`;

const SELECT_DUE_SQL = `SELECT id FROM queue_delivery
 WHERE state IN ('pending','retry') AND visible_at <= ?
 ORDER BY visible_at LIMIT ?`;

type Outcome = "ack" | { kind: "retry"; delaySeconds: number };

export class QueueDeliveryEngine {
  readonly #db: SelfHostD1Database;
  readonly #deliver: (queueName: string, message: QueueMessageLike) => Promise<void>;
  readonly #now: () => number;
  readonly #maxAttempts: number;
  readonly #defaultRetryDelaySeconds: number;

  constructor(opts: QueueDeliveryEngineOptions) {
    this.#db = opts.db;
    this.#deliver = opts.deliver;
    this.#now = opts.now ?? (() => Date.now());
    this.#maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.#defaultRetryDelaySeconds = opts.defaultRetryDelaySeconds ?? DEFAULT_RETRY_DELAY_SECONDS;
  }

  async send(queueName: string, body: unknown): Promise<string> {
    const id = crypto.randomUUID();
    const now = this.#now();
    await this.#db
      .prepare(
        `INSERT INTO queue_delivery (id, queue_name, payload, state, attempts, visible_at, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`,
      )
      .bind(id, queueName, JSON.stringify(body), now, now, now)
      .run();
    return id;
  }

  async deliverById(id: string): Promise<boolean> {
    const now = this.#now();
    const claimed = await this.#db
      .prepare(CLAIM_SQL)
      .bind(now, id, now)
      .all<{ attempts: number; id: string; payload: string; queueName: string }>();

    const row = claimed.results[0];
    if (!row) return false;

    // First call wins — subsequent ack/retry are no-ops
    let outcome: Outcome | undefined;
    const message: QueueMessageLike = {
      id: `${row.id}:${row.attempts}`,
      body: JSON.parse(row.payload),
      ack: () => {
        if (outcome !== undefined) return;
        outcome = "ack";
      },
      retry: (options) => {
        if (outcome !== undefined) return;
        outcome = {
          kind: "retry",
          delaySeconds: options?.delaySeconds ?? this.#defaultRetryDelaySeconds,
        };
      },
    };

    try {
      await this.#deliver(row.queueName, message);
    } catch (error) {
      // Consumer throw — treat as retry with the default delay (same branch as
      // "unhandled outcome" below). At max attempts the row is dead-lettered,
      // and last_error captures the message. Without this catch, the row would
      // remain `inflight` forever (invisible to the dead-letter CLI).
      const errorMessage = error instanceof Error ? error.message : String(error);
      outcome = { kind: "retry", delaySeconds: this.#defaultRetryDelaySeconds };
      await this.#persistOutcome(id, now, row.attempts, outcome, errorMessage);
      return true;
    }

    // Unhandled outcome: treated as retry with default delay
    if (outcome === undefined) {
      outcome = { kind: "retry", delaySeconds: this.#defaultRetryDelaySeconds };
    }

    await this.#persistOutcome(id, now, row.attempts, outcome);
    return true;
  }

  async deliverDue(limit: number = DEFAULT_DELIVER_DUE_LIMIT): Promise<number> {
    const now = this.#now();
    const due = await this.#db.prepare(SELECT_DUE_SQL).bind(now, limit).all<{ id: string }>();

    // Consumer max_batch_size semantics. The Cloudflare per-queue max_concurrency=5 for builds
    // is intentionally not modeled — consumer-side idempotent claim already prevents double
    // builds, and the queue_delivery table is shared across queue names.
    let count = 0;
    for (const row of due.results) {
      const ok = await this.deliverById(row.id);
      if (ok) count += 1;
    }
    return count;
  }

  /**
   * Crash recovery: rows stranded in `inflight` (process died between claim and
   * persist) become `retry` once older than the lease. Lease MUST exceed the
   * longest legitimate in-handler delivery (ruling R-P2-5: env-build exec caps
   * at 10 min, lease defaults to 15 min). Concurrent loser is a no-op —
   * business-side claim CAS keys on the per-attempt message id.
   */
  async sweepStaleInflight(leaseMs: number = 900_000): Promise<number> {
    const now = this.#now();
    const cutoff = now - leaseMs;
    const result = await this.#db
      .prepare(
        `UPDATE queue_delivery
            SET state = 'retry', visible_at = ?, updated_at = ?, last_error = 'lease expired'
          WHERE state = 'inflight' AND updated_at <= ?`,
      )
      .bind(now, now, cutoff)
      .run();
    return result.meta?.changes ?? 0;
  }

  async #persistOutcome(
    id: string,
    now: number,
    attempts: number,
    outcome: Outcome,
    lastError?: string,
  ): Promise<void> {
    if (outcome === "ack") {
      await this.#db
        .prepare(`UPDATE queue_delivery SET state = 'delivered', updated_at = ? WHERE id = ?`)
        .bind(now, id)
        .run();
      return;
    }

    // Retry path: dead-letter when attempts exhausted
    if (attempts >= this.#maxAttempts) {
      const errorMessage = lastError ?? "delivery attempts exhausted";
      await this.#db
        .prepare(
          `UPDATE queue_delivery
              SET state = 'dead', last_error = ?, updated_at = ?
            WHERE id = ?`,
        )
        .bind(errorMessage, now, id)
        .run();
      return;
    }

    const visibleAt = now + outcome.delaySeconds * 1000;
    await this.#db
      .prepare(
        `UPDATE queue_delivery SET state = 'retry', last_error = ?, visible_at = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(lastError ?? null, visibleAt, now, id)
      .run();
  }
}
