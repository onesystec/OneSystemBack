import { doublePrecision, integer, pgTable, uuid, varchar } from "drizzle-orm/pg-core";

/**
 * Fixed speed cameras (autovelox, Tutor/SICVE points), seeded once from OpenStreetMap (see scripts/seedSpeedCameras.ts) —
 * global reference data, not per-organization. Red-light cameras are left out. Nothing is stored per vehicle: the cameras of a
 * route are found from its own positions when asked for.
 */
export const speedCameras = pgTable("speed_cameras", {
  id: uuid("id").defaultRandom().primaryKey(),
  /** OSM node id, so re-running the seed updates in place. */
  osmKey: varchar("osm_key", { length: 30 }).notNull().unique(),
  lat: doublePrecision("lat").notNull(),
  lng: doublePrecision("lng").notNull(),
  /** The limit the camera enforces in km/h, when the map data has it. */
  maxspeed: integer("maxspeed"),
  name: varchar("name", { length: 150 }),
});

export type SpeedCamera = typeof speedCameras.$inferSelect;
