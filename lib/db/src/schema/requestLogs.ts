import { pgTable, text, integer, timestamp, uuid } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";

export const requestLogsTable = pgTable("request_logs", {
  id: uuid("id").primaryKey().defaultRandom(),
  method: text("method").notNull(),
  endpoint: text("endpoint").notNull(),
  statusCode: integer("status_code").notNull(),
  durationMs: integer("duration_ms").notNull(),
  platform: text("platform").notNull(),
  ipAddress: text("ip_address"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const insertRequestLogSchema = createInsertSchema(requestLogsTable).omit({
  id: true,
  createdAt: true,
});

export type InsertRequestLog = typeof requestLogsTable.$inferInsert;
export type RequestLog = typeof requestLogsTable.$inferSelect;
