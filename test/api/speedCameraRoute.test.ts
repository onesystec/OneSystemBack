import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** The cameras of a route come from its own positions when asked for; nothing is stored per vehicle. */
const mocks = vi.hoisted(() => ({
  getUserModules: vi.fn(),
  isPlatformUser: vi.fn(),
  owningOrgOf: vi.fn(),
  getVehicleForOrg: vi.fn(),
  getVehicleDeviceWindows: vi.fn(),
  getPositionHistory: vi.fn(),
  cameras: [] as unknown[],
}));

vi.mock("../../src/services/userModules.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/userModules.service.js")>()),
  getUserModules: mocks.getUserModules,
}));
vi.mock("../../src/services/platform.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/platform.service.js")>()),
  isPlatformUser: mocks.isPlatformUser,
  owningOrgOf: mocks.owningOrgOf,
}));
vi.mock("../../src/services/vehicle.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/vehicle.service.js")>()),
  getVehicleForOrg: mocks.getVehicleForOrg,
}));
vi.mock("../../src/services/vehicleAssignment.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/vehicleAssignment.service.js")>()),
  getVehicleDeviceWindows: mocks.getVehicleDeviceWindows,
}));
vi.mock("../../src/services/position.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/position.service.js")>()),
  getPositionHistory: mocks.getPositionHistory,
}));
vi.mock("../../src/db/client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/db/client.js")>()),
  db: { select: () => ({ from: async () => mocks.cameras }) },
}));

const { buildApp } = await import("../../src/api/app.js");
const { clearSpeedCameraCache } = await import("../../src/services/speedCameraDetection.service.js");

const VEHICLE = "00000000-0000-4000-8000-0000000000e2";
const CAMERA = { id: "c1", osmKey: "1", lat: 45.5, lng: 9.2, maxspeed: 90, name: null };
const M = 111_320;
// A point `northM` metres north of the camera and `eastM` east of the road line.
const point = (northM: number, seconds: number, eastM = 0) => ({
  lat: 45.5 + northM / M,
  lng: 9.2 + eastM / (M * Math.cos((45.5 * Math.PI) / 180)),
  ts: new Date(Date.UTC(2026, 11, 2, 10, 0, seconds)),
  speed: 80,
});

let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.resetAllMocks();
  clearSpeedCameraCache();
  mocks.cameras = [CAMERA];
  mocks.getUserModules.mockResolvedValue(["historial"]);
  mocks.getVehicleForOrg.mockResolvedValue({ id: VEHICLE, deviceId: "d1" });
  mocks.getVehicleDeviceWindows.mockResolvedValue([{ deviceId: "d1", from: new Date(0), to: null }]);
  // The history comes newest first, like the real one.
  mocks.getPositionHistory.mockResolvedValue([point(100, 8), point(-100, 0)]);
});

const login = () => ({ authorization: `Bearer ${app.jwt.sign({ userId: "u-cam", orgId: "org-cam", role: "viewer", allowedArea: null } as never)}` });
const get = (query: string, headers: Record<string, string> = login()) =>
  app.inject({ method: "GET", url: `/vehicles/${VEHICLE}/speed-cameras?${query}`, headers });
const q = "from=2026-12-02T00:00:00.000Z";

describe("GET /vehicles/:id/speed-cameras", () => {
  it("needs a login and the Storico section", async () => {
    expect((await get(q, {})).statusCode).toBe(401);
    mocks.getUserModules.mockResolvedValue(["mapa"]);
    expect((await get(q)).statusCode).toBe(403);
  });

  it("finds the cameras the positions went past", async () => {
    const res = await get(q);
    expect(res.statusCode).toBe(200);
    const rows = res.json() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cameraId: "c1", lat: 45.5, lng: 9.2, maxspeed: 90 });
  });

  it("ignores a camera on a road 60 m away", async () => {
    mocks.getPositionHistory.mockResolvedValue([point(100, 8, 60), point(-100, 0, 60)]);
    expect((await get(q)).json()).toEqual([]);
  });

  it("ignores a vehicle that is parked next to the camera", async () => {
    mocks.getPositionHistory.mockResolvedValue([point(2, 120), point(-2, 0)]);
    expect((await get(q)).json()).toEqual([]);
  });

  it("counts one pass when the same camera matches twice in a row", async () => {
    mocks.getPositionHistory.mockResolvedValue([point(100, 16), point(5, 8), point(-100, 0)]);
    expect(((await get(q)).json() as unknown[]).length).toBe(1);
  });

  it("is empty, not an error, with no cameras loaded or no device", async () => {
    mocks.cameras = [];
    expect((await get(q)).json()).toEqual([]);
    clearSpeedCameraCache();
    mocks.cameras = [CAMERA];
    mocks.getVehicleDeviceWindows.mockResolvedValue([]);
    expect((await get(q)).json()).toEqual([]);
  });

  it("404s a vehicle that is not the caller's", async () => {
    mocks.getVehicleForOrg.mockResolvedValue(undefined);
    expect((await get(q)).statusCode).toBe(404);
  });
});
