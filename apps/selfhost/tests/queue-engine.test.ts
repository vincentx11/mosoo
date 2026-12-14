import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { QueueDeliveryEngine, type QueueMessageLike } from "../src/queue/engine";
import { createTestD1Pair } from "./helpers/d1-pair";

const MIGRATION_DIR = join(import.meta.dir, "../../../pkgs/db/drizzle");
const migrationFile = readdirSync(MIGRATION_DIR)
  .filter((name) => name.includes("queue-delivery") && name.endsWith(".sql"))
  .sort()[0];
if (!migrationFile) throw new Error("queue_delivery migration not found");
const SETUP_SQL = readFileSync(join(MIGRATION_DIR, migrationFile), "utf8");

function freshEngine(
  overrides: {
    now?: () => number;
    deliver?: (queueName: string, message: QueueMessageLike) => Promise<void>;
  } = {},
) {
  const { client, database, close } = createTestD1Pair({ setupSql: SETUP_SQL });
  const nowRef = { value: 1_000 };
  const engine = new QueueDeliveryEngine({
    db: client,
    now: overrides.now ?? (() => nowRef.value),
    deliver: overrides.deliver ?? (async () => {}),
  });
  return { client, database, engine, nowRef, close };
}

describe("QueueDeliveryEngine", () => {
  test("send returns an id and the row lands pending", async () => {
    const { database, engine, close } = freshEngine();
    const id = await engine.send("api-command", { commandId: "cmd-1" });
    const row = database.query({
      sql: "SELECT state, attempts, queue_name FROM queue_delivery WHERE id = ?",
      params: [id],
      mode: "get",
    });
    expect(row.results[0]).toEqual({ state: "pending", attempts: 0, queue_name: "api-command" });
    close();
  });

  test("ack marks delivered; deliverDue then skips it", async () => {
    const { client, engine, close } = freshEngine({
      deliver: async (_q, message) => message.ack(),
    });
    const id = await engine.send("api-command", { commandId: "cmd-2" });
    expect(await engine.deliverById(id)).toBe(true);
    expect(await engine.deliverDue()).toBe(0); // nothing due: delivered is not picked
    const state = await client
      .prepare("SELECT state FROM queue_delivery WHERE id = ?")
      .bind(id)
      .first<string>("state");
    expect(state).toBe("delivered");
    close();
  });

  test("deliverDue picks business-released rows once their visibility elapsed", async () => {
    const { engine, nowRef, close } = freshEngine({
      deliver: async (_q, message) => message.retry({ delaySeconds: 0 }),
    });
    const id = await engine.send("api-command", { commandId: "cmd-3" });
    await engine.deliverById(id); // becomes retry with visible_at = now
    nowRef.value += 1;
    expect(await engine.deliverDue()).toBe(1); // poller re-picks the released row
    close();
  });

  test("deliverById claims once: duplicate concurrent delivery claims false for the loser", async () => {
    const seen: string[] = [];
    const { engine, close } = freshEngine({
      deliver: async (_q, message) => {
        seen.push(message.id);
        message.ack();
      },
    });
    const id = await engine.send("api-command", { commandId: "cmd-4" });
    const [a, b] = await Promise.all([engine.deliverById(id), engine.deliverById(id)]);
    expect([a, b].sort()).toEqual([false, true]);
    expect(seen).toHaveLength(1);
    close();
  });

  test("retry sets 30s visibility and a fresh message id per attempt", async () => {
    const deliveredMessageIds: string[] = [];
    const { engine, nowRef, close } = freshEngine({
      deliver: async (_q, message) => {
        deliveredMessageIds.push(message.id);
        message.retry();
      },
    });
    const id = await engine.send("api-command", { commandId: "cmd-5" });
    expect(await engine.deliverById(id)).toBe(true); // attempt 1, then retry()
    expect(await engine.deliverById(id)).toBe(false); // inside the 30s visibility window
    nowRef.value += 30_000;
    expect(await engine.deliverById(id)).toBe(true); // eligible again
    expect(new Set(deliveredMessageIds).size).toBe(2); // `${id}:${attempt}` fresh per delivery
    close();
  });

  test("six failed attempts dead-letters the row", async () => {
    const { client, engine, nowRef, close } = freshEngine({
      deliver: async (_q, message) => message.retry({ delaySeconds: 0 }),
    });
    const id = await engine.send("api-command", { commandId: "cmd-6" });
    for (let i = 0; i < 6; i += 1) {
      nowRef.value += 1;
      await engine.deliverById(id);
    }
    const row = await client
      .prepare("SELECT state, attempts, last_error FROM queue_delivery WHERE id = ?")
      .bind(id)
      .first<{ attempts: number; last_error: string | null; state: string }>();
    expect(row).toEqual({ state: "dead", attempts: 6, last_error: "delivery attempts exhausted" });
    close();
  });

  test("unhandled outcome (neither ack nor retry) ⇒ state=retry, visible_at=now+30s", async () => {
    const { client, engine, nowRef, close } = freshEngine({
      deliver: async () => {
        // deliberately neither ack() nor retry()
      },
    });
    const id = await engine.send("api-command", { commandId: "cmd-unhandled" });
    await engine.deliverById(id);
    const row = await client
      .prepare("SELECT state, visible_at FROM queue_delivery WHERE id = ?")
      .bind(id)
      .first<{ state: string; visible_at: number }>();
    expect(row).not.toBeNull();
    expect(row!.state).toBe("retry");
    expect(row!.visible_at).toBe(nowRef.value + 30_000);
    close();
  });

  test("consumer throw ⇒ retry with default delay; last_error captures the message", async () => {
    const { client, engine, nowRef, close } = freshEngine({
      deliver: async () => {
        throw new Error("transient upstream failure");
      },
    });
    const id = await engine.send("api-command", { commandId: "cmd-throw" });
    // First delivery throws — must still persist outcome (not strand 'inflight').
    expect(await engine.deliverById(id)).toBe(true);
    const retryRow = await client
      .prepare("SELECT state, visible_at, last_error, attempts FROM queue_delivery WHERE id = ?")
      .bind(id)
      .first<{ attempts: number; last_error: string | null; state: string; visible_at: number }>();
    expect(retryRow).not.toBeNull();
    expect(retryRow!.state).toBe("retry");
    expect(retryRow!.visible_at).toBe(nowRef.value + 30_000);
    expect(retryRow!.last_error).toBe("transient upstream failure");
    expect(retryRow!.attempts).toBe(1);

    // Exhaust retries — after 6 attempts the row must be dead-lettered with the throw message.
    for (let i = 1; i < 6; i += 1) {
      nowRef.value += 31_000;
      await engine.deliverById(id);
    }
    const deadRow = await client
      .prepare("SELECT state, attempts, last_error FROM queue_delivery WHERE id = ?")
      .bind(id)
      .first<{ attempts: number; last_error: string | null; state: string }>();
    expect(deadRow).not.toBeNull();
    expect(deadRow!.state).toBe("dead");
    expect(deadRow!.attempts).toBe(6);
    expect(deadRow!.last_error).toBe("transient upstream failure");
    close();
  });

  test("deliverDue survives a consumer throw on one row and continues the batch", async () => {
    const seen: string[] = [];
    const { engine, nowRef, close } = freshEngine({
      deliver: async (_q, message) => {
        seen.push(message.id);
        // First message throws; second acks.
        if (seen.length === 1) throw new Error("boom");
        message.ack();
      },
    });
    await engine.send("api-command", { commandId: "a" });
    await engine.send("api-command", { commandId: "b" });
    // Make both visible.
    nowRef.value += 1;
    const count = await engine.deliverDue();
    // deliverDue should have attempted both; neither is lost.
    expect(count).toBe(2);
    expect(seen.length).toBe(2);
    close();
  });

  // R-P2-18 amendment: a completed deliverById can never strand 'inflight' (unhandled
  // outcome auto-retries — see the pinned test above), so the crash the lease actually
  // models — process death between claim and persist — is staged via direct SQL.
  test("sweepStaleInflight recovers rows stranded in-flight past the lease", async () => {
    let clock = 1_000;
    const { client, engine, close } = freshEngine({ now: () => clock });
    const id = await engine.send("api-command", { commandId: "c1" });
    clock = 2_000;
    // claim → inflight（进程在 claim 与 persist 之间死亡 ⇒ 直接 SQL 模拟）
    await client
      .prepare(`UPDATE queue_delivery SET state = 'inflight', updated_at = 2000 WHERE id = ?`)
      .bind(id)
      .run();
    // 租约内：不动
    clock = 2_000 + 900_000 - 1;
    expect(await engine.sweepStaleInflight()).toBe(0);
    // 超租约：回收为 retry、可见于 now、last_error 记录
    clock = 2_000 + 900_000 + 1;
    expect(await engine.sweepStaleInflight()).toBe(1);
    const row = (await client
      .prepare(`SELECT state, visible_at, last_error FROM queue_delivery WHERE id = ?`)
      .bind(id)
      .first<{ state: string; visible_at: number; last_error: string }>())!;
    expect(row.state).toBe("retry");
    expect(row.visible_at).toBe(clock);
    expect(row.last_error).toBe("lease expired");
    // 回收后的行可再次投递
    close();
  });

  test("concurrent deliverById on same row delivers exactly once (Review Focus #2)", async () => {
    let delivered = 0;
    const { engine, close } = freshEngine({
      now: () => 1_000,
      deliver: async () => {
        delivered += 1;
        await Promise.resolve(); // 两条投递竞争同一行
      },
    });
    const id = await engine.send("api-command", { commandId: "dup" });
    await Promise.all([engine.deliverById(id), engine.deliverById(id)]);
    expect(delivered).toBe(1); // CAS claim：败者 0 行 RETURNING ⇒ no-op
    close();
  });
});
