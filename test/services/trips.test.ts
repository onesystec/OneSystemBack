import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/** A vehicle's trips: runs of movement split by a stop of 3 minutes or more, from every position of the period. */
vi.mock("../../src/db/client.js", async () => {
  const schema = await import("../../src/db/schema/index.js");
  const pg = new PGlite();
  return { db: drizzle(pg, { schema }), pool: {}, __pg: pg };
});

const clientModule = (await import("../../src/db/client.js")) as unknown as { __pg: PGlite };
const { getVehicleTrips } = await import("../../src/services/trips.service.js");
const pg = clientModule.__pg;

const DEV_A = "00000000-0000-4000-8000-0000000000a1";
const DEV_B = "00000000-0000-4000-8000-0000000000a2";
const at = (hhmmss: string) => new Date(`2026-12-01T${hhmmss}Z`);
const M_PER_DEG = 111_320;

/** Reports every 5 s northwards from `start` for `seconds`, at `speed` km/h, from latitude `lat0`. */
async function drive(device: string, start: string, seconds: number, speed: number, lat0 = 45) {
  let lat = lat0;
  for (let t = 0; t <= seconds; t += 5) {
    await pg.query("insert into positions (device_id, ts, lat, lng, speed) values ($1, $2, $3, $4, $5)", [device, new Date(at(start).getTime() + t * 1000).toISOString(), lat, 9, speed]);
    lat += ((speed / 3.6) * 5) / M_PER_DEG;
  }
}

beforeAll(async () => {
  await pg.exec("create table positions (device_id uuid not null, ts timestamptz not null, lat double precision not null, lng double precision not null, speed integer not null)");
  await drive(DEV_A, "10:00:00", 300, 50); // 5 min at 50 km/h: 4.2 km
  await drive(DEV_A, "10:15:00", 60, 30); // after a 10 minute stop: 1 minute at 30 km/h
  await pg.query("insert into positions (device_id, ts, lat, lng, speed) values ($1, $2, 45.5, 9, 0)", [DEV_A, at("10:07:00").toISOString()]); // idling in the stop
  await pg.query("insert into positions (device_id, ts, lat, lng, speed) values ($1, $2, 45.9, 9, 2)", [DEV_A, at("12:00:00").toISOString()]); // GPS drift: not a trip
  await drive(DEV_B, "09:00:00", 120, 60); // the vehicle's other device, on it before 09:30
});
afterAll(async () => {
  await pg.close();
});

const window = (deviceId: string, from: string, to: string | null) => ({ deviceId, from: new Date(from), to: to ? new Date(to) : null });

describe("getVehicleTrips", () => {
  it("splits the movement at the stops, with the distance, speeds and places of each trip", async () => {
    const trips = await getVehicleTrips([window(DEV_A, "2026-01-01T00:00:00Z", null)], at("00:00:00"), at("23:59:59"));
    expect(trips).toHaveLength(2);
    const [first, second] = trips as [(typeof trips)[number], (typeof trips)[number]];
    expect(first.index).toBe(1);
    expect(first.startedAt).toEqual(at("10:00:00"));
    expect(first.endedAt).toEqual(at("10:05:00"));
    expect(first.durationS).toBe(300);
    expect(first.distanceKm).toBeCloseTo(4.2, 1);
    expect(first.maxSpeed).toBe(50);
    expect(first.avgSpeed).toBeCloseTo(50, 0);
    expect(first.from.lat).toBeCloseTo(45, 3);
    expect(first.to.lat).toBeGreaterThan(first.from.lat);
    expect(first.stoppedBeforeS).toBeNull();
    expect(second.index).toBe(2);
    expect(second.startedAt).toEqual(at("10:15:00"));
    expect(second.durationS).toBe(60);
    expect(second.stoppedBeforeS).toBe(600);
  });

  it("does not make a trip of GPS drift at a standstill", async () => {
    const trips = await getVehicleTrips([window(DEV_A, "2026-01-01T00:00:00Z", null)], at("11:00:00"), at("13:00:00"));
    expect(trips).toEqual([]);
  });

  it("follows the devices the vehicle carried, each while it was on it", async () => {
    const windows = [window(DEV_B, "2026-01-01T00:00:00Z", "2026-12-01T09:30:00Z"), window(DEV_A, "2026-12-01T09:30:00Z", null)];
    const trips = await getVehicleTrips(windows, at("00:00:00"), at("23:59:59"));
    expect(trips.map((t) => t.startedAt)).toEqual([at("09:00:00"), at("10:00:00"), at("10:15:00")]);
    expect(trips[1]!.stoppedBeforeS).toBeGreaterThan(0);
  });

  it("is empty with no device on the vehicle", async () => {
    expect(await getVehicleTrips([], at("00:00:00"))).toEqual([]);
  });
});
