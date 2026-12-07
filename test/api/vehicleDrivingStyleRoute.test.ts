import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** GET /vehicles/:id/driving-style: one vehicle's numbers, carried out on the client that owns it when OneSystec asks. */
const mocks = vi.hoisted(() => ({
  getUserModules: vi.fn(),
  getDrivingStyle: vi.fn(),
  getVehicleTrend: vi.fn(),
  getVehicleForOrg: vi.fn(),
  isPlatformUser: vi.fn(),
  owningOrgOf: vi.fn(),
  listOrgIdsWithVehicles: vi.fn(),
}));

vi.mock("../../src/services/userModules.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/userModules.service.js")>()),
  getUserModules: mocks.getUserModules,
}));
vi.mock("../../src/services/drivingStyle.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/drivingStyle.service.js")>()),
  getDrivingStyle: mocks.getDrivingStyle,
  getVehicleTrend: mocks.getVehicleTrend,
}));
vi.mock("../../src/services/vehicle.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/vehicle.service.js")>()),
  getVehicleForOrg: mocks.getVehicleForOrg,
  listOrgIdsWithVehicles: mocks.listOrgIdsWithVehicles,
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
  mocks.getUserModules.mockResolvedValue(["conduccion", "peajes"]);
  mocks.getVehicleForOrg.mockResolvedValue({ id: VEHICLE });
  mocks.getDrivingStyle.mockResolvedValue({ days: 7, speedLimitKmh: 120, from: new Date(0), to: new Date(1), vehicles: [{ vehicleId: VEHICLE }] });
});

const login = (role = "viewer") => ({ authorization: `Bearer ${app.jwt.sign({ userId: "u-ds", orgId: "org-ds", role, allowedArea: null } as never)}` });
const get = (headers: Record<string, string> = login(), id = VEHICLE) => app.inject({ method: "GET", url: `/vehicles/${id}/driving-style?days=7`, headers });

describe("GET /vehicles/:id/driving-style", () => {
  it("needs a login and the Conducción section", async () => {
    expect((await get({})).statusCode).toBe(401);
    mocks.getUserModules.mockResolvedValue(["mapa"]);
    expect((await get()).statusCode).toBe(403);
  });

  it("answers the numbers of that vehicle alone, by the road, with the tolls for who has Peajes", async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json().vehicles).toHaveLength(1);
    expect(mocks.getDrivingStyle).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org-ds", vehicleId: VEHICLE, useRoadLimits: true, includeTolls: true, preferVelocity: true }));
    mocks.getUserModules.mockResolvedValue(["conduccion"]);
    await get();
    expect(mocks.getDrivingStyle).toHaveBeenLastCalledWith(expect.objectContaining({ includeTolls: false }));
  });

  it("is carried out on the client that owns the vehicle when OneSystec asks", async () => {
    mocks.isPlatformUser.mockResolvedValue(true);
    mocks.owningOrgOf.mockResolvedValue("org-client");
    expect((await get(login("admin"))).statusCode).toBe(200);
    expect(mocks.getVehicleForOrg).toHaveBeenCalledWith("org-client", VEHICLE, null);
    expect(mocks.getDrivingStyle).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org-client" }));
  });

  it("answers 404 for a vehicle that is not the caller's", async () => {
    mocks.getVehicleForOrg.mockResolvedValue(undefined);
    expect((await get()).statusCode).toBe(404);
  });
});

describe("GET /vehicles/:id/driving-style/trend", () => {
  const trend = (headers = login(), id = VEHICLE) => app.inject({ method: "GET", url: `/vehicles/${id}/driving-style/trend?days=7`, headers });

  it("answers the days of that vehicle, on its owning client for OneSystec", async () => {
    mocks.getVehicleTrend.mockResolvedValue([{ day: "2026-12-07" }]);
    const res = await trend();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ days: [{ day: "2026-12-07" }] });
    expect(mocks.getVehicleTrend).toHaveBeenCalledWith({ id: VEHICLE }, 7, 120);
    mocks.isPlatformUser.mockResolvedValue(true);
    mocks.owningOrgOf.mockResolvedValue("org-client");
    await trend(login("admin"));
    expect(mocks.getVehicleForOrg).toHaveBeenLastCalledWith("org-client", VEHICLE, null);
  });

  it("needs the Conducción section and the caller's vehicle", async () => {
    mocks.getUserModules.mockResolvedValue(["historial"]);
    expect((await trend()).statusCode).toBe(403);
    mocks.getUserModules.mockResolvedValue(["conduccion"]);
    mocks.getVehicleForOrg.mockResolvedValue(undefined);
    expect((await trend()).statusCode).toBe(404);
  });
});

describe("GET /driving-style (the whole fleet)", () => {
  const fleet = (headers = login()) => app.inject({ method: "GET", url: "/driving-style?days=7", headers });

  it("answers the caller's own organization", async () => {
    expect((await fleet()).statusCode).toBe(200);
    expect(mocks.getDrivingStyle).toHaveBeenCalledTimes(1);
    expect(mocks.getDrivingStyle).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org-ds" }));
    expect(mocks.listOrgIdsWithVehicles).not.toHaveBeenCalled();
  });

  it("puts every client's vehicles together for OneSystec's overview", async () => {
    mocks.isPlatformUser.mockResolvedValue(true);
    mocks.listOrgIdsWithVehicles.mockResolvedValue(["org-a", "org-b"]);
    mocks.getDrivingStyle.mockImplementation(async ({ orgId }: { orgId: string }) => ({ days: 7, speedLimitKmh: 120, from: new Date(0), to: new Date(1), vehicles: [{ vehicleId: `v-${orgId}` }] }));
    const res = await fleet(login("admin"));
    expect(res.statusCode).toBe(200);
    expect(res.json().vehicles.map((v: { vehicleId: string }) => v.vehicleId)).toEqual(["v-org-a", "v-org-b"]);
  });

  it("does not widen an account of OneSystec limited to a fleet", async () => {
    mocks.isPlatformUser.mockResolvedValue(true);
    const limited = { authorization: `Bearer ${app.jwt.sign({ userId: "u-ds", orgId: "org-ds", role: "admin", allowedArea: "Nord" } as never)}` };
    expect((await fleet(limited)).statusCode).toBe(200);
    expect(mocks.listOrgIdsWithVehicles).not.toHaveBeenCalled();
  });
});
