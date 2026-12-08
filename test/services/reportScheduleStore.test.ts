import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../src/db/client.js", async () => {
  const schema = await import("../../src/db/schema/index.js");
  const pg = new PGlite();
  return { db: drizzle(pg, { schema }), pool: {}, __pg: pg };
});

const { __pg: pg } = (await import("../../src/db/client.js")) as unknown as { __pg: PGlite };
const { listSchedules, setSchedule } = await import("../../src/services/reportSchedule.service.js");

const USER = "00000000-0000-4000-8000-000000000001";
const VEHICLE = "00000000-0000-4000-8000-0000000000a1";

beforeAll(async () => {
  await pg.exec(`create table users (id uuid primary key); insert into users values ('${USER}');`);
  for (const name of ["0055_report_schedules", "0056_report_schedule_vehicles"]) {
    await pg.exec(readFileSync(new URL(`../../drizzle/${name}.sql`, import.meta.url), "utf8"));
  }
});
afterAll(async () => {
  await pg.close();
});

const lastPeriod = async () => (await pg.query<{ last_period: string }>("select last_period from report_schedules")).rows[0]?.last_period;

describe("saving an automatic report", () => {
  it("keeps the vehicles chosen, and only a new frequency moves the period already dealt with", async () => {
    await setSchedule(USER, "uso-diario", "weekly", { vehicleIds: [VEHICLE] }, new Date("2026-12-01T10:00:00Z"));
    expect(await listSchedules(USER)).toEqual([{ type: "uso-diario", frequency: "weekly", fleetGroup: null, vehicleIds: [VEHICLE] }]);
    await setSchedule(USER, "uso-diario", "weekly", { fleetGroup: "DHL" }, new Date("2026-12-07T05:00:00Z"));
    expect(await listSchedules(USER)).toEqual([{ type: "uso-diario", frequency: "weekly", fleetGroup: "DHL", vehicleIds: null }]);
    expect(await lastPeriod()).toBe("2026-11-23");
    await setSchedule(USER, "uso-diario", "daily", {}, new Date("2026-12-07T05:00:00Z"));
    expect(await lastPeriod()).toBe("2026-12-06");
    await setSchedule(USER, "uso-diario", null);
    expect(await listSchedules(USER)).toEqual([]);
  });
});
