import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** GET /vehicles/:id/trips: the trips of the route history. */
const mocks = vi.hoisted(() => ({
  getUserModules: vi.fn(),
  getVehicleForOrg: vi.fn(),
  getVehicleDeviceWindows: vi.fn(),
  getVehicleTrips: vi.fn(),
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
vi.mock("../../src/services/trips.service.js", async (original) => ({ ...(await original<typeof import("../../src/services/trips.service.js")>()), getVehicleTrips: mocks.getVehicleTrips }));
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
  mocks.getUserModules.mockResolvedValue(["historial"]);
  mocks.getVehicleForOrg.mockResolvedValue({ id: VEHICLE, deviceId: "d1" });
  mocks.getVehicleDeviceWindows.mockResolvedValue([{ deviceId: "d1", from: new Date(0), to: null }]);
  mocks.getVehicleTrips.mockResolvedValue([{ index: 1, distanceKm: 12.3, durationS: 600 }]);
});

const login = (role = "viewer") => ({ authorization: `Bearer ${app.jwt.sign({ userId: "u-trips", orgId: "org-trips", role, allowedArea: null } as never)}` });
const get = (query: string, headers: Record<string, string> = login(), id = VEHICLE) => app.inject({ method: "GET", url: `/vehicles/${id}/trips?${query}`, headers });
const q = "from=2026-12-01T00:00:00.000Z&to=2026-12-02T00:00:00.000Z";

describe("GET /vehicles/:id/trips", () => {
  it("needs a login and the Storico section", async () => {
    expect((await get(q, {})).statusCode).toBe(401);
    mocks.getUserModules.mockResolvedValue(["alertas"]);
    expect((await get(q)).statusCode).toBe(403);
  });

  it("answers the trips of the vehicle in the range", async () => {
    const res = await get(q);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ trips: [{ index: 1, distanceKm: 12.3, durationS: 600 }], totals: { trips: 1, distanceKm: 12.3, durationS: 600 } });
    expect(mocks.getVehicleTrips).toHaveBeenCalledWith(expect.any(Array), new Date("2026-12-01T00:00:00.000Z"), new Date("2026-12-02T00:00:00.000Z"));
  });

  it("lists the newest 1000 trips but adds up all of them", async () => {
    mocks.getVehicleTrips.mockResolvedValue(Array.from({ length: 1002 }, (_, i) => ({ index: i + 1, distanceKm: 1.5, durationS: 60 })));
    const body = (await get(q)).json();
    expect(body.trips).toHaveLength(1000);
    expect(body.trips[0].index).toBe(1);
    expect(body.totals).toEqual({ trips: 1002, distanceKm: 1503, durationS: 60120 });
  });

  it("refuses a missing start, a bad vehicle and a range over 200 days, and answers 404 for another client's vehicle", async () => {
    expect((await get("to=2026-12-02T00:00:00.000Z")).statusCode).toBe(400);
    expect((await get(q, login(), "nope")).statusCode).toBe(400);
    expect((await get("from=2026-01-01T00:00:00.000Z&to=2026-12-02T00:00:00.000Z")).statusCode).toBe(400);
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
