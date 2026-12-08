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

// Monday: a depot-to-depot service of Mario from 07:00 to 10:00 Italian time. A circle on the way, and one where every drive starts.
vi.mock("../../src/services/driverDirectory.service.js", () => ({
  UNKNOWN_END_HOURS: 12,
  listVehicleUsages: async (_org: string, plate: string) =>
    plate === "AA111AA" ? [{ driver: { name: "Mario Rossi", phone: null, active: true }, from: "2026-12-07T06:00:00.000Z", to: "2026-12-07T09:00:00.000Z" }] : [],
}));
vi.mock("../../src/services/driverBeacon.service.js", () => ({ listRegisteredBeacons: async () => [] }));
vi.mock("../../src/services/geofence.service.js", () => ({
  listGeofencesForOrg: async (orgId: string) =>
    orgId === "org-reports"
      ? [
          { name: "Cliente Bianchi", type: "circle", lat: 45.05, lng: 9, radiusMeters: 300, path: null },
          { name: "Deposito", type: "circle", lat: 45, lng: 9, radiusMeters: 300, path: null },
        ]
      : [],
}));

const clientModule = (await import("../../src/db/client.js")) as unknown as { __pg: PGlite };
const pg = clientModule.__pg;
const { buildReport, minutesOutsideHours, daysOf, daysIn, mergeReports } = await import("../../src/services/reports.service.js");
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
    create table positions (device_id uuid not null, ts timestamptz not null, lat double precision not null, lng double precision not null, speed integer not null, io_data jsonb not null default '{}');
    create table vehicle_device_assignments (vehicle_id uuid not null, device_id uuid not null, from_ts timestamptz not null, to_ts timestamptz);
    create table vehicle_daily_km (vehicle_id uuid not null, day date not null, km double precision not null, updated_at timestamptz not null default now());
    create table vehicle_speeding_stretches (vehicle_id uuid not null, started_at timestamptz not null, lat double precision not null, lng double precision not null, peak_speed integer not null, limit_kmh integer not null, duration_s integer not null);
    insert into vehicle_device_assignments (vehicle_id, device_id, from_ts) values ('${VEH_A}', '${DEV_A}', '2026-01-01T00:00:00Z');
  `);
  // Monday 7 December 2026 (Italy is UTC+1): 07:30-08:10 (starts before work), 11:00-11:20 (inside). Saturday the 5th: 10:00-10:15 (a day off).
  await drive("2026-12-07T06:30:00Z", 40);
  await drive("2026-12-07T10:00:00Z", 20);
  await drive("2026-12-05T09:00:00Z", 15);
  // Standing far from the drives with the ignition on: 14:00-14:13 Italian time, then off; and a 3-minute halt at 16:00, too short to count.
  const standing = async (at: string, ignition: 0 | 1) =>
    pg.query("insert into positions (device_id, ts, lat, lng, speed, io_data) values ($1, $2, 45.5, 9, 0, $3)", [DEV_A, at, JSON.stringify({ "239": ignition })]);
  for (let minute = 0; minute <= 12; minute++) await standing(`2026-12-07T13:${String(minute).padStart(2, "0")}:00Z`, 1);
  await standing("2026-12-07T13:13:00Z", 0);
  await standing("2026-12-07T15:00:00Z", 1);
  await standing("2026-12-07T15:03:00Z", 0);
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
    // The day as a bar: the two drives, and the 13 minutes standing with the engine on (the 3-minute halt does not count).
    expect(monday.bar).toBe("m450-490;m660-680;i840-853");
    expect(monday.idle).toBe(13);
    expect(report.columns.map((c) => c.key)).not.toContain("bar");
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

describe("motore-acceso", () => {
  it("lists the stops of five minutes or more with the engine on", async () => {
    const report = await buildReport("motore-acceso", query);
    expect(report.title).toBe("Motore acceso da fermo");
    expect(report.rows.map((r) => [r.day, r.vehicle, r.from, r.until, r.minutes])).toEqual([["2026-12-07", "Furgone A", "14:00", "14:13", 13]]);
  });
});

describe("zone", () => {
  it("says when each vehicle came into and left each saved place", async () => {
    const report = await buildReport("zone", query);
    const atClient = report.rows.filter((r) => r.place === "Cliente Bianchi");
    expect(atClient.map((r) => [r.day, r.entry])).toEqual([
      ["2026-12-05", "10:06"],
      ["2026-12-07", "07:36"],
      ["2026-12-07", "11:06"],
    ]);
    expect(atClient.every((r) => r.exit !== null)).toBe(true);
    // The first report of the period is already in the depot: no way in for that stay.
    expect(report.rows.find((r) => r.place === "Deposito")).toMatchObject({ day: "2026-12-05", entry: null, exit: "10:00", stay: null });
  });

  it("says so when the client has no saved places", async () => {
    const report = await buildReport("zone", { ...query, orgId: "org-without-places" });
    expect(report.rows).toEqual([]);
    expect(report.notes[0]).toContain("Non ci sono luoghi salvati");
  });
});

describe("conducenti", () => {
  it("gives each recognised driver's hours per day and vehicle, and says what is left out", async () => {
    const report = await buildReport("conducenti", query);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ driver: "Mario Rossi", day: "2026-12-07", plate: "AA111AA", firstStart: "07:30", lastEnd: "08:10", trips: 1, driving: 40, source: "Registro servizi" });
    expect(report.notes.join(" ")).toContain("Viaggi senza conducente riconosciuto: 2");
  });
});

describe("lavoro-privato", () => {
  it("splits each vehicle's kilometres between working hours and the rest", async () => {
    const report = await buildReport("lavoro-privato", query);
    expect(report.rows).toHaveLength(1);
    const row = report.rows[0]!;
    expect(row.km as number).toBeCloseTo(62.5, 0);
    expect(row.privateKm as number).toBeCloseTo(37.5, 0); // 30 of the first 40 minutes, and the whole Saturday
    expect(row.workKm as number).toBeCloseTo(25, 0);
    expect(row.privateShare).toBe(60);
  });
});

describe("passaggi", () => {
  const point = { lat: 45.05, lng: 9, radiusMeters: 150, label: "Via Roma 1" };

  it("lists when each vehicle was by the point", async () => {
    const report = await buildReport("passaggi", { ...query, point });
    expect(report.rows.map((r) => [r.day, r.arrival, r.vehicle])).toEqual([
      ["2026-12-05", "10:06", "Furgone A"],
      ["2026-12-07", "07:36", "Furgone A"],
      ["2026-12-07", "11:06", "Furgone A"],
    ]);
    expect(report.notes[0]).toBe("Veicoli passati entro 150 m da: Via Roma 1.");
  });

  it("does not miss a vehicle that went by between two reports, and finds nobody where nobody went", async () => {
    // Reports are 139 m apart: only the line between them comes this close to the point.
    expect((await buildReport("passaggi", { ...query, point: { ...point, radiusMeters: 30 } })).rows).toHaveLength(3);
    expect((await buildReport("passaggi", { ...query, point: { ...point, lng: 9.5 } })).rows).toEqual([]);
  });
});

describe("mergeReports", () => {
  it("puts the clients' reports together, with the client beside the vehicle and the days in order", async () => {
    const one = await buildReport("passaggi", { ...query, point: { lat: 45.05, lng: 9, radiusMeters: 150 } });
    const merged = mergeReports([
      { client: "Uno", report: { ...one, rows: one.rows.slice(1) } },
      { client: "Due", report: { ...one, rows: one.rows.slice(0, 1) } },
    ]);
    expect(merged.columns.map((c) => c.key)).toEqual(["day", "arrival", "departure", "stay", "client", "vehicle", "plate", "fleet", "distance"]);
    expect(merged.rows.map((r) => r.client)).toEqual(["Due", "Uno", "Uno"]);
    expect(merged.notes).toEqual(one.notes);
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
