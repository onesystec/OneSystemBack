import { integer, jsonb, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core";

/**
 * Routes drawn on the streets (Google Roads API, see services/roadSnap.service.ts). A chunk of up to 100 reports is asked once: its answer
 * is kept here under a hash of the reports' coordinates, so opening the same route again costs nothing.
 */
export const roadSnapChunks = pgTable("road_snap_chunks", {
  /** sha1 of the chunk's coordinates (rounded to ~1 m) and of the version of the method. */
  key: varchar("key", { length: 64 }).primaryKey(),
  /** The street-following line, as a Google encoded polyline. */
  vertices: text("vertices").notNull(),
  /** [index of the report in the chunk, index of its vertex in the line] for each report Google placed on a road. */
  anchors: jsonb("anchors").$type<Array<[number, number]>>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** How many Roads API requests were made in a month (Pacific time, as Google bills): the monthly cap is kept against this. */
export const roadSnapUsage = pgTable("road_snap_usage", {
  /** "2026-12", or "r:2026-12" for the Routes API requests that bridge a silence (see roadSnap.service.ts). */
  month: varchar("month", { length: 16 }).primaryKey(),
  requests: integer("requests").notNull().default(0),
});
