import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The app's calibrated rules (2026-12-07): reports under a second apart cannot make a harsh event; higher thresholds and one event per
 * manoeuvre; the tracker's own Green Driving counts are not used; speeding is scored by the share of the time over the road's limit.
 * The public /v1 calculation keeps its thresholds (only the sub-second fix applies to both).
 */
vi.mock("../../src/db/client.js", async () => {
  const schema = await import("../../src/db/schema/index.js");
  const pg = new PGlite();
  return { db: drizzle(pg, { schema }), pool: {}, __pg: pg };
});

const VEH = "00000000-0000-4000-8000-0000000000c1";
const DEV = "00000000-0000-4000-8000-0000000000d1";
const VEHICLE = { id: VEH, name: "CAL", plate: "CA111LL", fleetGroup: null, deviceId: DEV, speedLimitKmh: null };
vi.mock("../../src/services/vehicle.service.js", () => ({ listVehiclesForOrg: async () => [VEHICLE] }));

const pg = ((await import("../../src/db/client.js")) as unknown as { __pg: PGlite }).__pg;
const { getDrivingStyle, getIncidentsBetween, clearDrivingStyleCache, speedingShareScore } = await import("../../src/services/drivingStyle.service.js");

const T0 = Date.parse("2026-12-01T06:00:00Z");
const M_PER_DEG = 111_320;
let lat = 45;
async function report(atMs: number, speed: number, angle = 0) {
  lat += (speed / 3.6) / M_PER_DEG; // roughly a second of travel
  await pg.query("insert into positions (device_id, ts, lat, lng, speed, angle, io_data) values ($1, $2, $3, 9, $4, $5, '{}')", [DEV, new Date(atMs).toISOString(), lat, speed, angle]);
}
const s = (seconds: number) => T0 + seconds * 1000;

beforeAll(async () => {
  await pg.exec(`
    create table positions (device_id uuid not null, ts timestamptz not null, lat double precision not null, lng double precision not null, speed integer not null, angle integer not null, io_data jsonb not null);
    create table devices (id uuid primary key, green_driving_since timestamptz);
    create table vehicles (id uuid primary key, device_id uuid);
    create table vehicle_device_assignments (vehicle_id uuid not null, device_id uuid not null, from_ts timestamptz not null, to_ts timestamptz);
    insert into vehicles values ('${VEH}', '${DEV}');
    insert into devices values ('${DEV}', '2026-01-01T00:00:00Z');
    insert into vehicle_device_assignments (vehicle_id, device_id, from_ts) values ('${VEH}', '${DEV}', '2026-01-01T00:00:00Z');
  `);
  for (const file of ["0052_vehicle_road_driving", "0053_vehicle_road_hard_drops"]) {
    for (const statement of readFileSync(new URL(`../../drizzle/${file}.sql`, import.meta.url), "utf8").split("--> statement-breakpoint")) await pg.exec(statement);
  }
  // 2 h 20 min of steady driving at 60 km/h, a report every 5 s.
  for (let t = 0; t <= 8400; t += 5) await report(s(t), 60);
  // A burst under a second apart with the heading jumping 40°: no corner was driven.
  await report(s(8410), 60, 0);
  await report(s(8410) + 300, 60, 40);
  // A braking of 4.0 m/s² (29 km/h in 2 s): harsh for the public rules, not for the calibrated ones.
  await report(s(8500), 80);
  await report(s(8502), 51);
  // One manoeuvre of two hits of 5 m/s², 2 s apart.
  await report(s(8600), 100);
  await report(s(8602), 64);
  await report(s(8604), 28);
  // The tracker's own Green Driving: a pile of events.
  for (let i = 0; i < 40; i++) await pg.query("update positions set io_data = '{\"253\": 3}' where ts = $1", [new Date(s(i * 60)).toISOString()]);
  // The road: an hour on known roads, a tenth of it over the limit.
  await pg.exec(`insert into vehicle_road_hourly (vehicle_id, hour, moving_s, known_s, over_s, km, known_km, over_km, toll_stations, hard_drops)
    values ('${VEH}', '2026-12-01T06:00:00Z', 3600, 3600, 360, 60, 60, 6, 0, 0)`);
});
afterAll(async () => {
  await pg.close();
});

const query = { orgId: "org-cal", days: 1, from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-02T00:00:00Z"), speedLimitKmh: 120 };

describe("the app's calculation", () => {
  it("counts only the hard braking, once per manoeuvre, from the GPS and not the tracker's counts", async () => {
    clearDrivingStyleCache();
    const v = (await getDrivingStyle({ ...query, preferVelocity: true, useRoadLimits: true })).vehicles[0]!;
    expect(v.eventSource).toBe("gps");
    expect(v.incidents.harshBraking).toBe(1);
    expect(v.incidents.harshCornering).toBe(0);
    expect(v.incidents.harshAcceleration).toBe(0);
  });

  it("scores speeding by the share of the time over the limit of the road", async () => {
    clearDrivingStyleCache();
    const v = (await getDrivingStyle({ ...query, preferVelocity: true, useRoadLimits: true })).vehicles[0]!;
    expect(v.speedingBasis).toBe("road");
    expect(v.scores!.speeding).toBe(75); // 100 - 2.5 × 10 %
    expect(speedingShareScore({ overS: 0, knownS: 3600 })).toBe(100);
    expect(speedingShareScore({ overS: 3600, knownS: 3600 })).toBe(0);
    expect(speedingShareScore({ overS: 100, knownS: 300 })).toBeUndefined(); // too little on known roads to say
    expect(speedingShareScore(undefined)).toBeUndefined();
  });

  it("lists the same manoeuvre once in a trip's events", async () => {
    const events = await getIncidentsBetween([{ deviceId: DEV, from: new Date(0), to: null }], new Date(s(8400)), new Date(s(8700)), 120, { calibrated: true });
    expect(events.filter((e) => e.type === "harshBraking")).toHaveLength(1);
    expect(events.filter((e) => e.type === "harshCornering")).toHaveLength(0);
  });
});

describe("the public calculation", () => {
  it("keeps its thresholds, counting each hit, and no sub-second corner", async () => {
    clearDrivingStyleCache();
    const v = (await getDrivingStyle({ ...query, orgId: "org-public" })).vehicles[0]!;
    expect(v.incidents.harshBraking).toBe(3); // the 4.0 m/s² one and the two hits of the manoeuvre
    expect(v.incidents.harshCornering).toBe(0);
  });
});
