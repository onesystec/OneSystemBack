import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** GET /vehicles/:id/incidents: the events of a stretch of the route history. */
const mocks = vi.hoisted(() => ({
  getUserModules: vi.fn(),
  getVehicleForOrg: vi.fn(),
  getVehicleDeviceWindows: vi.fn(),
  getIncidentsBetween: vi.fn(),
  isPlatformUser: vi.fn(),
  owningOrgOf: vi.fn(),
}));

vi.mock("../../src/services/userModules.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/userModules.service.js")>()),
  getUserModules: mocks.getUserModules,
}));
vi.mock("../../src/services/vehicle.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/vehicle.service.js")>()),
  getVehicleForOrg: mocks.getVehicleForOrg,
}));
vi.mock("../../src/services/vehicleAssignment.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/vehicleAssignment.service.js")>()),
  getVehicleDeviceWindows: mocks.getVehicleDeviceWindows,
}));
vi.mock("../../src/services/drivingStyle.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/drivingStyle.service.js")>()),
  getIncidentsBetween: mocks.getIncidentsBetween,
}));
vi.mock("../../src/services/platform.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/platform.service.js")>()),
  isPlatformUser: mocks.isPlatformUser,
  owningOrgOf: mocks.owningOrgOf,
}));

const { buildApp } = await import("../../src/api/app.js");
const VEHICLE = "00000000-0000-4000-8000-0000000000e1";

let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getUserModules.mockResolvedValue(["historial", "conduccion"]);
  mocks.getVehicleForOrg.mockResolvedValue({ id: VEHICLE, deviceId: "d1", speedLimitKmh: 90 });
  mocks.getVehicleDeviceWindows.mockResolvedValue([{ deviceId: "d1", from: new Date(0), to: null }]);
  mocks.getIncidentsBetween.mockResolvedValue([{ type: "speeding" }]);
});

const login = (role = "viewer") => ({ authorization: `Bearer ${app.jwt.sign({ userId: "u-inc", orgId: "org-inc", role, allowedArea: null } as never)}` });
const get = (query: string, headers: Record<string, string> = login(), id = VEHICLE) => app.inject({ method: "GET", url: `/vehicles/${id}/incidents?${query}`, headers });
const q = "from=2026-12-01T10:00:00.000Z&to=2026-12-01T11:00:00.000Z";

describe("GET /vehicles/:id/incidents", () => {
  it("needs a login and the Storico section", async () => {
    expect((await get(q, {})).statusCode).toBe(401);
    mocks.getUserModules.mockResolvedValue(["alertas"]);
    expect((await get(q)).statusCode).toBe(403);
  });

  it("answers the events between the two moments, with the vehicle's limit and the road limits", async () => {
    const res = await get(q);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ incidents: [{ type: "speeding" }] });
    expect(mocks.getIncidentsBetween).toHaveBeenCalledWith(expect.any(Array), new Date("2026-12-01T10:00:00.000Z"), new Date("2026-12-01T11:00:00.000Z"), 90, { roadOf: VEHICLE, harsh: true, calibrated: true });
  });

  it("leaves the harsh manoeuvres out for who has not got the driving style", async () => {
    mocks.getUserModules.mockResolvedValue(["historial"]);
    await get(q);
    expect(mocks.getIncidentsBetween).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), 90, { roadOf: VEHICLE, harsh: false, calibrated: true });
  });

  it("refuses a bad range or vehicle and answers 404 for another client's", async () => {
    expect((await get("from=2026-12-01T10:00:00.000Z")).statusCode).toBe(400);
    expect((await get("from=2026-12-02T10:00:00.000Z&to=2026-12-01T10:00:00.000Z")).statusCode).toBe(400);
    expect((await get("from=2026-09-01T10:00:00.000Z&to=2026-12-01T10:00:00.000Z")).statusCode).toBe(400);
    expect((await get(q, login(), "nope")).statusCode).toBe(400);
    mocks.getVehicleForOrg.mockResolvedValue(undefined);
    expect((await get(q)).statusCode).toBe(404);
  });

  it("is carried out on the client that owns the vehicle when OneSystec asks", async () => {
    mocks.isPlatformUser.mockResolvedValue(true);
    mocks.owningOrgOf.mockResolvedValue("org-client");
    expect((await get(q, login("admin"))).statusCode).toBe(200);
    expect(mocks.getVehicleForOrg).toHaveBeenCalledWith("org-client", VEHICLE, null);
  });
});
