import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEMO_VEHICLES, demoRecords, demoStateAt } from "../../src/services/demoFleet.js";

vi.mock("../../src/db/client.js", async () => {
  const schema = await import("../../src/db/schema/index.js");
  const pg = new PGlite();
  return { db: drizzle(pg, { schema }), pool: {}, __pg: pg };
});

const NOW = new Date("2026-12-08T10:00:00Z");

describe("the invented drives", () => {
  it("never jump: between two reports a vehicle moves no further than it could", () => {
    for (const v of DEMO_VEHICLES) {
      const records = demoRecords(v, NOW.getTime() - 86_400_000, NOW.getTime());
      expect(records.some((r) => r.gps.speed > 0)).toBe(true);
      expect(records.some((r) => r.gps.speed === 0)).toBe(true);
      for (let i = 1; i < records.length; i++) {
        const a = records[i - 1]!.gps;
        const b = records[i]!.gps;
        const seconds = (records[i]!.timestamp.getTime() - records[i - 1]!.timestamp.getTime()) / 1000;
        const metres = Math.hypot((b.latitude - a.latitude) * 111_320, (b.longitude - a.longitude) * 83_000);
        expect(metres / seconds).toBeLessThan(40);
        expect(b.speed).toBeLessThan(100);
      }
    }
  });

  it("counts the same odometer whenever it is asked, and it never goes back", () => {
    const v = DEMO_VEHICLES[0]!;
    let previous = 0;
    for (let ts = NOW.getTime(); ts < NOW.getTime() + 8 * 3_600_000; ts += 60_000) {
      const { odometerM } = demoStateAt(v, ts);
      expect(odometerM).toBeGreaterThanOrEqual(previous);
      previous = odometerM;
    }
  });
});

describe("the demonstration company", () => {
  let service: typeof import("../../src/services/demoCompany.service.js");
  let pg: PGlite;

  beforeAll(async () => {
    const client = (await import("../../src/db/client.js")) as unknown as { __pg: PGlite };
    pg = client.__pg;
    // PGlite has no TimescaleDB or PostGIS: the real tables are made from the migrations, leaving those statements out.
    const files = readdirSync("drizzle").filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      for (const statement of readFileSync(`drizzle/${file}`, "utf8").split("--> statement-breakpoint")) {
        try {
          await pg.exec(statement);
        } catch (err) {
          if (!/timescale|hypertable|postgis|geography|geog|retention|compression/i.test(`${statement} ${(err as Error).message}`)) throw err;
        }
      }
    }
    service = await import("../../src/services/demoCompany.service.js");
  });
  afterAll(async () => {
    await pg.close();
  });

  const count = async (sql: string) => Number((await pg.query<{ n: string }>(sql)).rows[0]!.n);

  it("is created once, keeps two weeks of drives and follows a changed password", async () => {
    const { orgId } = await service.ensureDemoCompany("first-password-1");
    await service.ensureDemoCompany("second-password-2");
    expect(await count("select count(*) n from organizations")).toBe(1);
    expect(await count("select count(*) n from vehicles")).toBe(6);
    expect(await count("select count(*) n from users where role = 'viewer'")).toBe(1);

    const { authenticate } = await import("../../src/services/auth.service.js");
    expect(await authenticate(service.DEMO_EMAIL, "second-password-2")).toBeTruthy();
    expect(await authenticate(service.DEMO_EMAIL, "first-password-1")).toBeNull();

    await service.advanceDemoFleet(orgId, NOW);
    const stored = await count("select count(*) n from positions");
    expect(stored).toBeGreaterThan(20_000);
    expect(stored).toBeLessThan(200_000);
    expect(await count("select count(*) n from device_events where type = 'ignition_change'")).toBeGreaterThan(100);
    expect(await count("select count(*) n from device_events where type = 'tracking_gap'")).toBe(0);

    // A minute later only the new reports are added, and what fell out of the two weeks is gone.
    await service.advanceDemoFleet(orgId, new Date(NOW.getTime() + 86_400_000));
    expect(await count(`select count(*) n from positions where ts < '${new Date(NOW.getTime() - 13 * 86_400_000).toISOString()}'`)).toBe(0);
    expect(await count("select count(*) n from (select device_id, ts from positions group by 1, 2 having count(*) > 1) d")).toBe(0);
  }, 240_000);

  it("never takes over an account that is not the demo's", async () => {
    await pg.exec("update organizations set plan = 'free'");
    await expect(service.ensureDemoCompany("another-password")).rejects.toThrow(/real account/);
  });
});
