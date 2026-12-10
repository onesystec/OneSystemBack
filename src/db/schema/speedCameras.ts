import { boolean, doublePrecision, integer, pgTable, smallint, uuid, varchar } from "drizzle-orm/pg-core";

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
  /**
   * The road the camera watches: the direction (degrees clockwise from north, 0-359) in which its traffic travels, taken from the OSM
   * way beside it (see src/services/speedCameraRoad.ts). Null when no road was found next to it: the camera then matches any heading.
   */
  heading: smallint("heading"),
  /** True when that road is one-way (a motorway carriageway): only traffic going `heading` is the camera's. Otherwise both ways are. */
  oneway: boolean("oneway"),
});

export type SpeedCamera = typeof speedCameras.$inferSelect;
