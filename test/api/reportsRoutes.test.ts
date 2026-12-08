import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** GET /reports/:type: the fleet reports as a table or as an Excel file. */
const mocks = vi.hoisted(() => ({
  getUserModules: vi.fn(),
  buildReport: vi.fn(),
  isPlatformUser: vi.fn(),
  owningOrgOf: vi.fn(),
  listOrgsWithVehicles: vi.fn(),
  findUserById: vi.fn(),
  canEmailLoginCodes: vi.fn(),
  sendReportEmail: vi.fn(),
  listSchedules: vi.fn(),
  setSchedule: vi.fn(),
}));
vi.mock("../../src/services/reportSchedule.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/reportSchedule.service.js")>()),
  listSchedules: mocks.listSchedules,
  setSchedule: mocks.setSchedule,
}));
vi.mock("../../src/services/vehicle.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/vehicle.service.js")>()),
  listOrgsWithVehicles: mocks.listOrgsWithVehicles,
}));
vi.mock("../../src/services/auth.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/auth.service.js")>()),
  findUserById: mocks.findUserById,
}));
vi.mock("../../src/services/email.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/email.service.js")>()),
  canEmailLoginCodes: mocks.canEmailLoginCodes,
  sendReportEmail: mocks.sendReportEmail,
}));

vi.mock("../../src/services/userModules.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/userModules.service.js")>()),
  getUserModules: mocks.getUserModules,
}));
vi.mock("../../src/services/reports.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/reports.service.js")>()),
  buildReport: mocks.buildReport,
}));
vi.mock("../../src/services/platform.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/platform.service.js")>()),
  isPlatformUser: mocks.isPlatformUser,
  owningOrgOf: mocks.owningOrgOf,
}));

const { buildApp } = await import("../../src/api/app.js");
const { romeDay } = await import("../../src/services/dailyKm.service.js");
const VEHICLE = "00000000-0000-4000-8000-0000000000e1";

const table = { type: "uso-diario", title: "Uso giornaliero", from: "2026-12-01", to: "2026-12-07", columns: [{ key: "vehicle", label: "Veicolo", type: "text" }], rows: [{ vehicle: "A" }], notes: ["nota"] };

let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getUserModules.mockResolvedValue(["historial"]);
  mocks.buildReport.mockResolvedValue(table);
});

const login = (role = "viewer", allowedArea: string | null = null) => ({ authorization: `Bearer ${app.jwt.sign({ userId: "u-rep", orgId: "org-rep", role, allowedArea } as never)}` });
const get = (type: string, query: string, headers: Record<string, string> = login()) => app.inject({ method: "GET", url: `/reports/${type}?${query}`, headers });
const q = "from=2026-12-01&to=2026-12-07";

describe("GET /reports/:type", () => {
  it("needs a login and the Storico section", async () => {
    expect((await get("uso-diario", q, {})).statusCode).toBe(401);
    mocks.getUserModules.mockResolvedValue(["alertas"]);
    expect((await get("uso-diario", q)).statusCode).toBe(403);
  });

  it("answers the table, asked in the language of the person and for the area they are restricted to", async () => {
    const res = await get("uso-diario", `${q}&lang=es`, login("viewer", "DHL"));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ report: table });
    expect(mocks.buildReport).toHaveBeenCalledWith("uso-diario", expect.objectContaining({ orgId: "org-rep", allowedArea: "DHL", from: "2026-12-01", to: "2026-12-07", language: "es" }));
  });

  it("gives the same table as an Excel file", async () => {
    const res = await get("uso-diario", `${q}&format=xlsx`);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("spreadsheetml.sheet");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="onetrack-uso-diario-2026-12-01_2026-12-07.xlsx"');
    expect(res.rawPayload.subarray(0, 2).toString()).toBe("PK");
  });

  it("refuses an unknown report, bad days, a backwards period and too long a period", async () => {
    expect((await get("nope", q)).statusCode).toBe(404);
    expect((await get("uso-diario", "from=2026-12-01")).statusCode).toBe(400);
    expect((await get("uso-diario", "from=2026-13-45&to=2026-12-07")).statusCode).toBe(400);
    expect((await get("uso-diario", "from=2026-12-07&to=2026-12-01")).statusCode).toBe(400);
    expect((await get("uso-diario", "from=2026-10-01&to=2026-12-07")).statusCode).toBe(400); // a whole fleet: a month at most
    expect((await get("uso-diario", `from=2026-09-01&to=2026-12-07&vehicleId=${VEHICLE}`)).statusCode).toBe(400); // one vehicle: three months
    expect((await get("uso-diario", `from=2026-10-10&to=2026-12-07&vehicleId=${VEHICLE}`)).statusCode).toBe(200);
  });

  it("ends the period today at the latest", async () => {
    await get("uso-diario", "from=2026-12-01&to=2099-01-01");
    expect(mocks.buildReport).toHaveBeenCalledWith("uso-diario", expect.objectContaining({ to: romeDay(new Date()) }));
  });

  it("is made on the client that owns the vehicle when OneSystec asks for one", async () => {
    mocks.isPlatformUser.mockResolvedValue(true);
    mocks.owningOrgOf.mockResolvedValue("org-client");
    await get("uso-diario", `${q}&vehicleId=${VEHICLE}`, login("admin"));
    expect(mocks.buildReport).toHaveBeenCalledWith("uso-diario", expect.objectContaining({ orgId: "org-client", vehicleId: VEHICLE }));
  });

  it("is made for every client, with its name, when OneSystec asks for the whole fleet; its fleet filter picks one client", async () => {
    mocks.isPlatformUser.mockResolvedValue(true);
    mocks.listOrgsWithVehicles.mockResolvedValue([
      { id: "org-1", name: "Alfa" },
      { id: "org-2", name: "Beta" },
    ]);
    const all = await get("uso-diario", q, login("admin"));
    expect(all.json().report.rows).toEqual([
      { vehicle: "A", client: "Alfa" },
      { vehicle: "A", client: "Beta" },
    ]);
    mocks.buildReport.mockClear();
    await get("uso-diario", `${q}&fleetGroup=Beta`, login("admin"));
    expect(mocks.buildReport).toHaveBeenCalledTimes(1);
    expect(mocks.buildReport).toHaveBeenCalledWith("uso-diario", expect.objectContaining({ orgId: "org-2", fleetGroup: undefined }));
  });

  it("needs a point for the passes report", async () => {
    expect((await get("passaggi", q)).statusCode).toBe(400);
    expect((await get("passaggi", `${q}&lat=45&lng=9&place=Via%20Roma`)).statusCode).toBe(200);
    expect(mocks.buildReport).toHaveBeenCalledWith("passaggi", expect.objectContaining({ point: { lat: 45, lng: 9, radiusMeters: 150, label: "Via Roma" } }));
  });
});

describe("POST /reports/:type/email", () => {
  const send = (headers = login()) => app.inject({ method: "POST", url: `/reports/uso-diario/email?${q}`, headers });

  it("sends the Excel file to the person's own address", async () => {
    mocks.canEmailLoginCodes.mockReturnValue(true);
    mocks.findUserById.mockResolvedValue({ id: "u-rep", email: "me@example.com" });
    mocks.sendReportEmail.mockResolvedValue(true);
    const status = await app.inject({ method: "GET", url: "/reports/email-status", headers: login() });
    expect(status.json()).toEqual({ available: true, to: "me@example.com" });
    const res = await send();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sentTo: "me@example.com" });
    expect(mocks.sendReportEmail).toHaveBeenCalledWith("me@example.com", expect.objectContaining({ filename: "onetrack-uso-diario-2026-12-01_2026-12-07.xlsx", rows: 1 }), "it");
  });

  it("says when email is not set up, and when the provider refuses", async () => {
    mocks.canEmailLoginCodes.mockReturnValue(false);
    expect((await app.inject({ method: "GET", url: "/reports/email-status", headers: login() })).json()).toEqual({ available: false, to: null });
    expect((await send()).statusCode).toBe(503);
    mocks.canEmailLoginCodes.mockReturnValue(true);
    mocks.findUserById.mockResolvedValue({ id: "u-other", email: "me@example.com" });
    mocks.sendReportEmail.mockResolvedValue(false);
    expect((await send()).statusCode).toBe(502);
  });
});

describe("automatic reports", () => {
  const put = (type: string, frequency: string, headers = login()) => app.inject({ method: "PUT", url: `/reports/${type}/schedule`, headers, payload: { frequency } });

  it("lists what the person receives, and turns one on or off for themselves", async () => {
    mocks.canEmailLoginCodes.mockReturnValue(true);
    mocks.findUserById.mockResolvedValue({ id: "u-rep", email: "me@example.com" });
    mocks.listSchedules.mockResolvedValue([{ type: "uso-diario", frequency: "weekly" }]);
    const list = await app.inject({ method: "GET", url: "/reports/schedules", headers: login() });
    expect(list.json()).toEqual({ available: true, to: "me@example.com", schedules: [{ type: "uso-diario", frequency: "weekly" }] });
    expect((await put("uso-diario", "monthly")).statusCode).toBe(200);
    expect(mocks.setSchedule).toHaveBeenLastCalledWith("u-rep", "uso-diario", "monthly", { fleetGroup: undefined, vehicleIds: undefined });
    const picked = (payload: Record<string, unknown>) => app.inject({ method: "PUT", url: "/reports/uso-diario/schedule", headers: login(), payload });
    expect((await picked({ frequency: "weekly", vehicleIds: [VEHICLE] })).statusCode).toBe(200);
    expect(mocks.setSchedule).toHaveBeenLastCalledWith("u-rep", "uso-diario", "weekly", { fleetGroup: undefined, vehicleIds: [VEHICLE] });
    expect((await picked({ frequency: "weekly", vehicleIds: [] })).statusCode).toBe(400);
    expect((await picked({ frequency: "weekly", vehicleIds: [VEHICLE], fleetGroup: "DHL" })).statusCode).toBe(400);
    expect((await put("uso-diario", "off")).statusCode).toBe(200);
    expect(mocks.setSchedule).toHaveBeenLastCalledWith("u-rep", "uso-diario", null, { fleetGroup: undefined, vehicleIds: undefined });
  });

  it("refuses a report that needs a point, another frequency, someone without the history and a look into a client's account", async () => {
    mocks.canEmailLoginCodes.mockReturnValue(true);
    expect((await put("passaggi", "weekly")).statusCode).toBe(404);
    expect((await put("uso-diario", "hourly")).statusCode).toBe(400);
    mocks.isPlatformUser.mockResolvedValue(true);
    const managing = { authorization: `Bearer ${app.jwt.sign({ userId: "u-rep", orgId: "org-client", role: "admin", allowedArea: null, actingAs: true } as never)}` };
    expect((await put("uso-diario", "weekly", managing)).statusCode).toBe(403);
    mocks.getUserModules.mockResolvedValue(["mapa"]);
    expect((await put("uso-diario", "weekly")).statusCode).toBe(403);
    expect(mocks.setSchedule).not.toHaveBeenCalled();
  });
});
