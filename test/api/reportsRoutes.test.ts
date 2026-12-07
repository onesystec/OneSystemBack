import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** GET /reports/:type: the fleet reports as a table or as an Excel file. */
const mocks = vi.hoisted(() => ({
  getUserModules: vi.fn(),
  buildReport: vi.fn(),
  isPlatformUser: vi.fn(),
  owningOrgOf: vi.fn(),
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
});
