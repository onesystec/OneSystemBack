import { integer, pgTable, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { users } from "./users.js";

/** A report a person asked to receive by itself, to their own email. No row: nothing is sent. */
export const reportSchedules = pgTable(
  "report_schedules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    reportType: varchar("report_type", { length: 30 }).notNull(),
    frequency: varchar("frequency", { length: 10 }).notNull(),
    /** Which vehicles: one group, or the ones picked. Both empty: all the person sees. */
    fleetGroup: varchar("fleet_group", { length: 100 }),
    vehicleIds: uuid("vehicle_ids").array(),
    /** The first day (in Italy) of the last period dealt with, so a period is never sent twice. */
    lastPeriod: varchar("last_period", { length: 10 }).notNull(),
    /** Sends of the current period that did not go through. */
    failures: integer("failures").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({ userReport: uniqueIndex("report_schedules_user_report_idx").on(table.userId, table.reportType) }),
);

export type ReportSchedule = typeof reportSchedules.$inferSelect;
