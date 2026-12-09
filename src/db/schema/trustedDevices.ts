import { index, pgTable, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { users } from "./users.js";

/**
 * A phone that has been confirmed by email once and may sign in with its fingerprint or face from then on (no password, no email).
 * The app keeps the secret in the phone's secure storage behind the biometric prompt; here only a hash of it is kept. A row is
 * created only by a session that passed the email confirmation, and an account has at most a few of them (see
 * trustedDevice.service.ts). It dies when the person removes it, when the password changes, or after months without use.
 */
export const trustedDevices = pgTable(
  "trusted_devices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** SHA-256 (hex) of the secret held by the phone. */
    secretHash: varchar("secret_hash", { length: 64 }).notNull(),
    /** A readable name for the list ("App OneTrack · Android"). */
    label: varchar("label", { length: 120 }).notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [index("trusted_devices_user_idx").on(table.userId)],
);

export type TrustedDevice = typeof trustedDevices.$inferSelect;
