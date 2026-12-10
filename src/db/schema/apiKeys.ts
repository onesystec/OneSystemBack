import { relations } from "drizzle-orm";
import { pgTable, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { organizations } from "./organizations.js";

/**
 * Long-lived credentials for third-party integrations (as opposed to the JWTs issued
 * on login, which are meant for the frontend's own browser session). Only a SHA-256
 * hash of the key is stored — the plaintext key is shown to the user once, at creation.
 */
export const apiKeys = pgTable("api_keys", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  name: varchar("name", { length: 100 }).notNull(),
  keyHash: varchar("key_hash", { length: 64 }).notNull().unique(),
  /** First few characters of the plaintext key, e.g. "osk_live_a1b2c3", so the owner
   * can recognize which key is which in a list without ever seeing the full value again. */
  keyPrefix: varchar("key_prefix", { length: 20 }).notNull(),
  /** Hard restriction to one área (e.g. "DHL") — the key only ever sees that área's vehicles.
   * null = full access to the whole organization's fleet. */
  allowedArea: varchar("allowed_area", { length: 50 }),
  /** What the key may read (see services/apiKeyScopes.ts): "vehicles", "tolls", "speed_cameras". Keys made before scopes existed keep "vehicles". */
  scopes: text("scopes").array().notNull().default(["vehicles"]),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const apiKeysRelations = relations(apiKeys, ({ one }) => ({
  organization: one(organizations, { fields: [apiKeys.orgId], references: [organizations.id] }),
}));

export type ApiKey = typeof apiKeys.$inferSelect;
export type NewApiKey = typeof apiKeys.$inferInsert;
