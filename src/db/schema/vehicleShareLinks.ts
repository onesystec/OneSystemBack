import { index, pgTable, timestamp, uniqueIndex, uuid, varchar } from "drizzle-orm/pg-core";
import { organizations } from "./organizations.js";
import { users } from "./users.js";
import { vehicles } from "./vehicles.js";

/**
 * A link that lets somebody without an account follow one vehicle for a while. Only the hash of its secret is kept: the link
 * itself is shown once, when it is made. It ends at `expiresAt`, or before if somebody cancels it.
 */
export const vehicleShareLinks = pgTable(
  "vehicle_share_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    vehicleId: uuid("vehicle_id")
      .notNull()
      .references(() => vehicles.id, { onDelete: "cascade" }),
    /** SHA-256 of the secret, in hex. */
    tokenHash: varchar("token_hash", { length: 64 }).notNull(),
    /** Who made it: removing that account ends its links too. */
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [uniqueIndex("vehicle_share_links_token_idx").on(table.tokenHash), index("vehicle_share_links_vehicle_idx").on(table.vehicleId)],
);

export type VehicleShareLink = typeof vehicleShareLinks.$inferSelect;
