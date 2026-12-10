import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * "Stile di guida" judged by the limit of each road: the migration, the job's recompute from positions, the stored totals, and what the
 * driving style and its incident list say once they cover the window. Uses the real road-limit index (the A22 at Bolzano is 110 for cars).
 */
vi.mock("../../src/db/client.js", async () => {
  const schema = await import("../../src/db/schema/index.js");
  const pg = new PGlite();
  return { db: drizzle(pg, { schema }), pool: {}, __pg: pg };
});

const VEH_FAST = "00000000-0000-4000-8000-0000000000e1";
const VEH_SLOW = "00000000-0000-4000-8000-0000000000e2";
const DEV_FAST = "00000000-0000-4000-8000-0000000000a1";
const DEV_SLOW = "00000000-0000-4000-8000-0000000000a2";
const FAST = { id: VEH_FAST, name: "FAST", plate: "FF111FF", fleetGroup: null, deviceId: DEV_FAST, speedLimitKmh: null };
const SLOW = { id: VEH_SLOW, name: "SLOW", plate: "SS222SS", fleetGroup: null, deviceId: DEV_SLOW, speedLimitKmh: null };
vi.mock("../../src/services/vehicle.service.js", () => ({ listVehiclesForOrg: async () => [FAST, SLOW] }));

const clientModule = (await import("../../src/db/client.js")) as unknown as { __pg: PGlite };
const pg = clientModule.__pg;
const { recomputeRoadStats, getRoadTotals, daysWithoutRoadStats } = await import("../../src/services/roadDriving.service.js");
const { getDrivingStyle, getIncidentsBetween, getVehicleIncidents, getVehicleTrend, clearDrivingStyleCache } = await import("../../src/services/drivingStyle.service.js");

// The A22 at Bolzano: 110 km/h for cars.
const A22 = { lat: 46.491375, lng: 11.3591755 };
const DAY = new Date("2026-12-01T00:00:00Z");
const NEXT = new Date("2026-12-02T00:00:00Z");
const at = (hhmmss: string) => new Date(`2026-12-01T${hhmmss}Z`);

/** Reports every 5 s from `start`, `count` of them, at one place and speed (the positions only need to be on that road). */
async function drive(device: string, start: Date, count: number, speed: number) {
  for (let k = 0; k < count; k++) {
    await pg.query("insert into positions (device_id, ts, lat, lng, speed, angle) values ($1, $2, $3, $4, $5, $6)", [
      device,
      new Date(start.getTime() + k * 5000).toISOString(),
      A22.lat,
      A22.lng,
      speed,
      0,
    ]);
  }
}

beforeAll(async () => {
  await pg.exec(`
    create table positions (device_id uuid not null, ts timestamptz not null, lat double precision not null, lng double precision not null, speed integer not null, angle integer not null);
    create table vehicles (id uuid primary key, device_id uuid);
    create table devices (id uuid primary key, green_driving_since timestamptz);
    create table vehicle_device_assignments (vehicle_id uuid not null, device_id uuid not null, from_ts timestamptz not null, to_ts timestamptz);
    create table toll_plazas (id uuid primary key, osm_key text, name text, operator text, lat double precision, lng double precision, points jsonb default '[]', gate_roads jsonb);
    insert into vehicles (id, device_id) values ('${VEH_FAST}', '${DEV_FAST}'), ('${VEH_SLOW}', '${DEV_SLOW}');
  `);
  // The migration as shipped.
  for (const file of ["0052_vehicle_road_driving", "0053_vehicle_road_hard_drops"]) {
    for (const statement of readFileSync(new URL(`../../drizzle/${file}.sql`, import.meta.url), "utf8").split("--> statement-breakpoint")) {
      await pg.exec(statement);
    }
  }
  await drive(DEV_FAST, at("10:00:00"), 61, 130); // 5 minutes at 130 on a 110 road
  await drive(DEV_SLOW, at("10:00:00"), 61, 100); // and 5 minutes at 100
});
afterAll(async () => {
  await pg.close();
});

const query = { orgId: "org-road", days: 1, from: DAY, to: NEXT, speedLimitKmh: 120, useRoadLimits: true, includeTolls: true };

describe("before anything is stored", () => {
  it("falls back to the count by one limit and says so", async () => {
    const result = await getDrivingStyle(query);
    const fast = result.vehicles.find((v) => v.name === "FAST")!;
    expect(fast.speedingBasis).toBe("limit");
    expect(fast.incidents.speeding).toBe(1); // 130 is over the usual 120
    expect(fast.road).toBeNull();
    expect(await daysWithoutRoadStats(2, new Date("2026-12-02T12:00:00Z"))).toHaveLength(3);
  });
});

describe("recomputeRoadStats", () => {
  it("stores the hour of each vehicle and the stretch over the limit", async () => {
    const result = await recomputeRoadStats(DAY, NEXT);
    expect(result).toMatchObject({ vehicles: 2, points: 122 });
    const totals = await getRoadTotals([VEH_FAST, VEH_SLOW], DAY, NEXT);
    const fast = totals.get(VEH_FAST)!;
    expect(fast.movingS).toBe(300);
    expect(fast.knownS).toBe(300);
    expect(fast.overS).toBe(300);
    expect(fast.stretches).toBe(1);
    expect(fast.maxOverKmh).toBe(20);
    const slow = totals.get(VEH_SLOW)!;
    expect(slow.overS).toBe(0);
    expect(slow.stretches).toBe(0);
  });

  it("is the same when run again, and keeps what it has where the positions are gone", async () => {
    await recomputeRoadStats(DAY, NEXT);
    expect((await getRoadTotals([VEH_FAST], DAY, NEXT)).get(VEH_FAST)!.overS).toBe(300);
    // The positions are pruned: reading the period again finds nothing, and must not wipe what was stored.
    await pg.exec("create table positions_kept as select * from positions; delete from positions");
    expect(await recomputeRoadStats(DAY, NEXT)).toMatchObject({ vehicles: 0, points: 0 });
    expect((await getRoadTotals([VEH_FAST], DAY, NEXT)).get(VEH_FAST)!.overS).toBe(300);
    await pg.exec("insert into positions select * from positions_kept; drop table positions_kept");
    expect(await daysWithoutRoadStats(2, new Date("2026-12-02T12:00:00Z"))).toHaveLength(2); // the 1st has data now
  });

  it("reads again the days that hold hours stored before the hard drops were counted", async () => {
    await pg.exec(`update vehicle_road_hourly set hard_drops = null where vehicle_id = '${VEH_SLOW}'`);
    expect(await daysWithoutRoadStats(2, new Date("2026-12-02T12:00:00Z"))).toHaveLength(3);
    expect((await getRoadTotals([VEH_SLOW], DAY, NEXT)).get(VEH_SLOW)!.hardDrops).toBeNull();
    await recomputeRoadStats(DAY, NEXT);
    expect(await daysWithoutRoadStats(2, new Date("2026-12-02T12:00:00Z"))).toHaveLength(2);
    expect((await getRoadTotals([VEH_SLOW], DAY, NEXT)).get(VEH_SLOW)!.hardDrops).toBe(0);
  });

  it("totals only the hours of the window asked for", async () => {
    const other = await getRoadTotals([VEH_FAST], new Date("2026-12-01T12:00:00Z"), NEXT);
    expect(other.size).toBe(0);
  });
});

describe("Stile di guida with the stored totals", () => {
  it("judges speeding by the road and gives the percentages, tolls included for who has Peajes", async () => {
    clearDrivingStyleCache();
    const result = await getDrivingStyle(query);
    const fast = result.vehicles.find((v) => v.name === "FAST")!;
    const slow = result.vehicles.find((v) => v.name === "SLOW")!;
    expect(fast.speedingBasis).toBe("road");
    expect(fast.incidents.speeding).toBe(1);
    expect(fast.road).toMatchObject({ movingHours: 0.1, knownPct: 100, timeOverPct: 100, overStretches: 1, maxOverKmh: 20 });
    expect(fast.road!.tolls).toEqual({ stations: 0, tolls: 0, per100Km: null });
    expect(fast.road!.slowdowns).toEqual({ count: 0, per100Km: null });
    expect(slow.speedingBasis).toBe("road");
    expect(slow.incidents.speeding).toBe(0); // 100 is under the road's 110, though the same car would be over a limit of 90
    expect(slow.road).toMatchObject({ timeOverPct: 0, overStretches: 0 });
  });

  it("leaves the tolls out for a client without Peajes, and the app's extras out of the public calculation", async () => {
    clearDrivingStyleCache();
    expect((await getDrivingStyle({ ...query, includeTolls: false })).vehicles[0]!.road!.tolls).toBeNull();
    const publicApi = await getDrivingStyle({ orgId: "org-public", days: 1, from: DAY, to: NEXT, speedLimitKmh: 120 });
    expect(publicApi.vehicles[0]).not.toHaveProperty("road");
    expect(publicApi.vehicles[0]).not.toHaveProperty("speedingBasis");
  });

  it("uses the count by one limit for a window the stored totals do not reach back to", async () => {
    clearDrivingStyleCache();
    const early = await getDrivingStyle({ ...query, orgId: "org-early", days: 30, from: new Date("2026-10-01T00:00:00Z") });
    expect(early.vehicles[0]!.speedingBasis).toBe("limit");
  });

  it("works out the stretches of a window that has just ended, which the job has not stored yet", async () => {
    await pg.exec("create table stretches_kept as select * from vehicle_speeding_stretches; delete from vehicle_speeding_stretches");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:10:00Z"));
    try {
      const incidents = await getIncidentsBetween([{ deviceId: DEV_FAST, from: new Date(0), to: null }], at("09:59:00"), at("10:06:00"), 120, { roadOf: VEH_FAST, harsh: false });
      expect(incidents).toHaveLength(1);
      expect(incidents[0]).toMatchObject({ type: "speeding", speed: 130, speedLimit: 110 });
    } finally {
      vi.useRealTimers();
      await pg.exec("insert into vehicle_speeding_stretches select * from stretches_kept; drop table stretches_kept");
    }
  });

  it("lists the stretches over the limit of the road in the incidents", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T09:00:00Z"));
    try {
      const incidents = await getVehicleIncidents([{ deviceId: DEV_FAST, from: new Date(0), to: null }], 1, 120, VEH_FAST);
      const speeding = incidents.filter((i) => i.type === "speeding");
      expect(speeding).toHaveLength(1);
      expect(speeding[0]).toMatchObject({ speed: 130, speedLimit: 110 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the trend of a vehicle's score", () => {
  const vehicle = { id: VEH_FAST, deviceId: DEV_FAST, speedLimitKmh: null };
  const now = new Date("2026-12-03T18:00:00Z");

  it("has each of the last days, scored when there was enough driving to judge", async () => {
    // 40 minutes of steady, gentle driving on the 3rd.
    await drive(DEV_FAST, new Date("2026-12-03T08:00:00Z"), 481, 100);
    clearDrivingStyleCache();
    const trend = await getVehicleTrend(vehicle, 3, 120, now);
    expect(trend.map((d) => d.day)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
    expect(trend[0]!.scores).toBeNull(); // only 5 minutes that day: too little to judge
    expect(trend[1]).toMatchObject({ drivingHours: 0, distanceKm: 0, scores: null });
    expect(trend[2]!.drivingHours).toBeCloseTo(0.7, 1);
    expect(trend[2]!.scores).toMatchObject({ overall: 100, speeding: 100 }); // no stored stretch over the limit that day
  });

  it("counts the speeding of each day by the stretches over the limit of the road", async () => {
    await pg.exec(`insert into vehicle_speeding_stretches values ('${VEH_FAST}', '2026-12-03T08:10:00Z', 46.49, 11.36, 125, 110, 30)`);
    clearDrivingStyleCache();
    const day = (await getVehicleTrend(vehicle, 1, 120, now))[0]!;
    expect(day.day).toBe("2026-12-03");
    expect(day.scores!.speeding).toBeLessThan(100);
    await pg.exec("delete from vehicle_speeding_stretches where started_at = '2026-12-03T08:10:00Z'");
  });
});
