import { PGlite } from "@electric-sql/pglite";
import ExcelJS from "exceljs";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/** The fleet reports and their Excel file: what each says for a small fleet with known trips, stretches and kilometres. */
vi.mock("../../src/db/client.js", async () => {
  const schema = await import("../../src/db/schema/index.js");
  const pg = new PGlite();
  return { db: drizzle(pg, { schema }), pool: {}, __pg: pg };
});

const VEH_A = "00000000-0000-4000-8000-0000000000a1";
const VEH_B = "00000000-0000-4000-8000-0000000000b1";
const DEV_A = "00000000-0000-4000-8000-0000000000d1";
const VEHICLES = [
  { id: VEH_A, name: "Furgone A", plate: "AA111AA", fleetGroup: "DHL", deviceId: DEV_A },
  { id: VEH_B, name: "Furgone B", plate: "BB222BB", fleetGroup: "UNIVEX", deviceId: null },
];
vi.mock("../../src/services/vehicle.service.js", () => ({ listVehiclesForOrg: async () => VEHICLES }));

const day = { enabled: true, start: "08:00", end: "18:00" };
vi.mock("../../src/services/settings.service.js", () => ({
  getSettings: async () => ({
    workingHours: { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day, saturday: { ...day, enabled: false }, sunday: { ...day, enabled: false } },
  }),
}));

const clientModule = (await import("../../src/db/client.js")) as unknown as { __pg: PGlite };
const pg = clientModule.__pg;
const { buildReport, minutesOutsideHours, daysOf, daysIn } = await import("../../src/services/reports.service.js");
const { reportToXlsx } = await import("../../src/services/reportsExcel.js");

const M_PER_DEG = 111_320;
/** Reports every 10 s going north from `startUtc` for `minutes`, at 50 km/h. */
async function drive(startUtc: string, minutes: number) {
  let lat = 45;
  for (let t = 0; t <= minutes * 60; t += 10) {
    await pg.query("insert into positions (device_id, ts, lat, lng, speed) values ($1, $2, $3, $4, $5)", [
      DEV_A,
      new Date(new Date(startUtc).getTime() + t * 1000).toISOString(),
      lat,
      9,
      50,
    ]);
    lat += ((50 / 3.6) * 10) / M_PER_DEG;
  }
}

beforeAll(async () => {
  await pg.exec(`
    create table positions (device_id uuid not null, ts timestamptz not null, lat double precision not null, lng double precision not null, speed integer not null);
    create table vehicle_device_assignments (vehicle_id uuid not null, device_id uuid not null, from_ts timestamptz not null, to_ts timestamptz);
    create table vehicle_daily_km (vehicle_id uuid not null, day date not null, km double precision not null, updated_at timestamptz not null default now());
    create table vehicle_speeding_stretches (vehicle_id uuid not null, started_at timestamptz not null, lat double precision not null, lng double precision not null, peak_speed integer not null, limit_kmh integer not null, duration_s integer not null);
    insert into vehicle_device_assignments (vehicle_id, device_id, from_ts) values ('${VEH_A}', '${DEV_A}', '2026-01-01T00:00:00Z');
  `);
  // Monday 7 December 2026 (Italy is UTC+1): 07:30-08:10 (starts before work), 11:00-11:20 (inside). Saturday the 5th: 10:00-10:15 (a day off).
  await drive("2026-12-07T06:30:00Z", 40);
  await drive("2026-12-07T10:00:00Z", 20);
  await drive("2026-12-05T09:00:00Z", 15);
  await pg.exec(`
    insert into vehicle_daily_km (vehicle_id, day, km) values ('${VEH_A}', '2026-12-05', 12.5), ('${VEH_A}', '2026-12-07', 55.04), ('${VEH_A}', '2026-12-08', 99);
    insert into vehicle_speeding_stretches values ('${VEH_A}', '2026-12-07T10:05:00Z', 45.01, 9.0, 112, 90, 40), ('${VEH_A}', '2026-12-04T10:05:00Z', 45.02, 9.0, 130, 110, 25);
  `);
});
afterAll(async () => {
  await pg.close();
});

const query = { orgId: "org-reports", from: "2026-12-05", to: "2026-12-07" };

describe("days", () => {
  it("lists and counts the days of a period, both ends in", () => {
    expect(daysOf("2026-12-05", "2026-12-07")).toEqual(["2026-12-05", "2026-12-06", "2026-12-07"]);
    expect(daysIn("2026-12-05", "2026-12-07")).toBe(3);
    expect(daysIn("2026-12-07", "2026-12-07")).toBe(1);
  });
});

describe("uso-diario", () => {
  it("has a row per vehicle and day with trips, counted on the day each began (Italian time)", async () => {
    const report = await buildReport("uso-diario", query);
    expect(report.title).toBe("Uso giornaliero");
    expect(report.rows.map((r) => [r.day, r.vehicle, r.trips])).toEqual([
      ["2026-12-05", "Furgone A", 1],
      ["2026-12-07", "Furgone A", 2],
    ]);
    const monday = report.rows[1]!;
    expect(monday.firstStart).toBe("07:30");
    expect(monday.lastEnd).toBe("11:20");
    expect(monday.driving).toBe(60);
    expect(monday.maxSpeed).toBe(50);
    expect(monday.km as number).toBeCloseTo(49.9, 0); // 60 minutes at 50 km/h
    expect(monday.avgSpeed as number).toBeCloseTo(50, 0);
  });

  it("answers in Spanish when asked, and only for the vehicle or the fleet asked", async () => {
    const es = await buildReport("uso-diario", { ...query, language: "es" });
    expect(es.title).toBe("Uso diario");
    expect(es.columns.find((c) => c.key === "plate")!.label).toBe("Matrícula");
    expect((await buildReport("uso-diario", { ...query, fleetGroup: "UNIVEX" })).rows).toEqual([]);
    expect((await buildReport("uso-diario", { ...query, vehicleId: VEH_A })).rows).toHaveLength(2);
  });
});

describe("chilometraggio", () => {
  it("has a row per vehicle with a column per day and the total, zero where nothing was driven", async () => {
    const report = await buildReport("chilometraggio", query);
    expect(report.columns.map((c) => c.label)).toEqual(["Veicolo", "Targa", "Flotta", "05/12", "06/12", "07/12", "Totale km"]);
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0]).toMatchObject({ vehicle: "Furgone A", plate: "AA111AA", fleet: "DHL" });
    const a = report.rows[0]!;
    expect([a["d_2026-12-05"], a["d_2026-12-06"], a["d_2026-12-07"], a.total]).toEqual([12.5, 0, 55, 67.5]);
    expect(report.rows[1]!.total).toBe(0);
  });
});

describe("eccessi-velocita", () => {
  it("lists each stretch over the limit of the road in the period, with where", async () => {
    const report = await buildReport("eccessi-velocita", query);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ day: "2026-12-07", time: "11:05", vehicle: "Furgone A", speed: 112, limit: 90, over: 22, duration: 40 });
    expect(report.rows[0]!.position).toEqual({ text: "45.01000, 9.00000", url: "https://www.google.com/maps?q=45.01,9" });
    expect(report.notes.join(" ")).toContain("OpenStreetMap");
    expect((await buildReport("eccessi-velocita", { ...query, from: "2026-12-04", to: "2026-12-04" })).rows).toHaveLength(1);
  });
});

describe("fuori-orario", () => {
  it("lists the trips with minutes outside the working hours: before opening, and a whole day off", async () => {
    const report = await buildReport("fuori-orario", query);
    expect(report.rows.map((r) => [r.day, r.start, r.end, r.outside])).toEqual([
      ["2026-12-05", "10:00", "10:15", 15],
      ["2026-12-07", "07:30", "08:10", 30],
    ]);
  });

  it("counts the minutes of a trip outside the hours", () => {
    const hours = { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day, saturday: { ...day, enabled: false }, sunday: { ...day, enabled: false } };
    expect(minutesOutsideHours({ startedAt: new Date("2026-12-07T10:00:00Z"), endedAt: new Date("2026-12-07T10:30:00Z") }, hours)).toBe(0);
    expect(minutesOutsideHours({ startedAt: new Date("2026-12-07T16:50:00Z"), endedAt: new Date("2026-12-07T17:30:00Z") }, hours)).toBe(29); // 18:01 to 18:29: the last minute of the day's hours is still work
  });
});

describe("the Excel file", () => {
  it("holds the same table with real numbers, days and times, a link that opens, and an Info sheet", async () => {
    const report = await buildReport("eccessi-velocita", query);
    const file = await reportToXlsx(report, new Date("2026-12-08T10:00:00Z"));
    expect(file.subarray(0, 2).toString()).toBe("PK");
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet("Eccessi di velocità")!;
    expect(sheet.getRow(1).values).toEqual([undefined, "Data", "Ora", "Veicolo", "Targa", "Flotta", "Velocità (km/h)", "Limite (km/h)", "Eccesso (km/h)", "Durata (s)", "Posizione"]);
    const row = sheet.getRow(2);
    expect((row.getCell(1).value as Date).toISOString().slice(0, 10)).toBe("2026-12-07");
    expect(row.getCell(1).numFmt).toBe("dd/mm/yyyy");
    const time = row.getCell(2).value as Date; // Excel keeps a time as a fraction of a day, read back as a date on its day zero
    expect([time.getUTCHours(), time.getUTCMinutes()]).toEqual([11, 5]);
    expect(row.getCell(2).numFmt).toBe("hh:mm");
    expect(row.getCell(6).value).toBe(112);
    expect((row.getCell(10).value as { hyperlink: string }).hyperlink).toBe("https://www.google.com/maps?q=45.01,9");
    expect(workbook.getWorksheet("Info")).toBeDefined();
  });

  it("writes an empty report too", async () => {
    const empty = await buildReport("fuori-orario", { ...query, from: "2026-11-01", to: "2026-11-02" });
    expect(empty.rows).toEqual([]);
    const file = await reportToXlsx(empty);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file as unknown as ArrayBuffer);
    expect(workbook.getWorksheet("Viaggi fuori orario")!.rowCount).toBe(1);
  });
});
