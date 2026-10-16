import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type QueueDeliveryState = "dead" | "delivered" | "inflight" | "pending" | "retry";

export const queueDeliveryTable = sqliteTable(
  "queue_delivery",
  {
    id: text("id").primaryKey(),
    queueName: text("queue_name").notNull(),
    payload: text("payload").notNull(),
    state: text("state").$type<QueueDeliveryState>().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    visibleAt: integer("visible_at").notNull(),
    lastError: text("last_error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("queue_delivery_state_visible_idx").on(table.state, table.visibleAt)],
);

export type QueueDeliveryRow = typeof queueDeliveryTable.$inferSelect;
