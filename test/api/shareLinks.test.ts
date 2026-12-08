import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getVehicleForOrg: vi.fn(),
  listShareLinks: vi.fn(),
  createShareLink: vi.fn(),
  revokeShareLink: vi.fn(),
  findOpenShare: vi.fn(),
  getLatestPosition: vi.fn(),
}));

const granted = vi.hoisted(() => ({ modules: [] as string[] }));
vi.mock("../../src/services/userModules.service.js", () => ({ getUserModules: async () => granted.modules }));
vi.mock("../../src/services/vehicle.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/vehicle.service.js")>()),
  getVehicleForOrg: mocks.getVehicleForOrg,
}));
vi.mock("../../src/services/position.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/position.service.js")>()),
  getLatestPosition: mocks.getLatestPosition,
}));
vi.mock("../../src/services/shareLink.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/shareLink.service.js")>()),
  listShareLinks: mocks.listShareLinks,
  createShareLink: mocks.createShareLink,
  revokeShareLink: mocks.revokeShareLink,
  findOpenShare: mocks.findOpenShare,
}));

const { buildApp } = await import("../../src/api/app.js");

const VEHICLE = "123e4567-e89b-12d3-a456-426614174000";
const TOKEN = "a".repeat(43);

describe("live tracking links", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  beforeAll(async () => {
    app = await buildApp();
  });
  afterAll(async () => {
    await app.close();
  });

  const as = (role: string, allowedArea: string | null = null) => ({
    authorization: `Bearer ${app.jwt.sign({ userId: "u1", orgId: "org-1", role, allowedArea } as never)}`,
  });

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    granted.modules = ["mapa"];
  });

  const create = (headers: Record<string, string>, hours = 8) => app.inject({ method: "POST", url: `/vehicles/${VEHICLE}/share-links`, headers, payload: { hours } });

  it("makes a link for a vehicle the caller can see, scoped to their área", async () => {
    mocks.getVehicleForOrg.mockResolvedValue({ id: VEHICLE });
    mocks.createShareLink.mockResolvedValue({ id: "l1", token: TOKEN, createdAt: new Date(), expiresAt: new Date() });
    const res = await create(as("manager", "DHL"));
    expect(res.statusCode).toBe(201);
    expect(res.json().token).toBe(TOKEN);
    expect(mocks.getVehicleForOrg).toHaveBeenCalledWith("org-1", VEHICLE, "DHL");
    expect(mocks.createShareLink).toHaveBeenCalledWith({ orgId: "org-1", vehicleId: VEHICLE, userId: "u1", hours: 8 });
  });

  it("refuses a read-only user, a user without the map, another duration and a vehicle out of reach", async () => {
    expect((await create(as("viewer"))).statusCode).toBe(403);
    granted.modules = [];
    expect((await create(as("manager"))).statusCode).toBe(403);
    granted.modules = ["mapa"];
    expect((await create(as("owner"), 10_000)).statusCode).toBe(400);
    mocks.getVehicleForOrg.mockResolvedValue(undefined);
    expect((await create(as("owner"))).statusCode).toBe(404);
    expect(mocks.createShareLink).not.toHaveBeenCalled();
  });

  it("needs a sign-in to list or cancel links", async () => {
    expect((await app.inject({ method: "GET", url: `/vehicles/${VEHICLE}/share-links` })).statusCode).toBe(401);
    expect((await app.inject({ method: "DELETE", url: `/vehicles/${VEHICLE}/share-links/${VEHICLE}` })).statusCode).toBe(401);
  });

  it("tells whoever holds the link only the vehicle and where it is", async () => {
    mocks.findOpenShare.mockResolvedValue({ id: "l1", expiresAt: new Date("2026-12-09T10:00:00Z"), name: "Furgone", plate: "AB123CD", deviceId: "d1" });
    mocks.getLatestPosition.mockResolvedValue({ deviceId: "d1", lat: 41.9, lng: 12.5, speed: 42, angle: 90, ts: new Date("2026-12-08T10:00:00Z"), ioData: { 239: 1 } });
    const res = await app.inject({ method: "POST", url: "/live-share", payload: { token: TOKEN } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({
      vehicle: "AB123CD",
      expiresAt: "2026-12-09T10:00:00.000Z",
      position: { lat: 41.9, lng: 12.5, speed: 42, angle: 90, ts: "2026-12-08T10:00:00.000Z" },
    });
  });

  it("answers the same for a wrong, ended or malformed link", async () => {
    mocks.findOpenShare.mockResolvedValue(undefined);
    expect((await app.inject({ method: "POST", url: "/live-share", payload: { token: TOKEN } })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/live-share", payload: { token: "short" } })).statusCode).toBe(404);
    expect(mocks.findOpenShare).toHaveBeenCalledTimes(1);
  });
});
