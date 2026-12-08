import { beforeEach, describe, expect, it, vi } from "vitest";

/** The reports that go out by themselves: which period, once only, and as the person would see them. */
const state = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, updates: [] as Array<Record<string, unknown>>, claim: true }));
const mocks = vi.hoisted(() => ({
  findUserById: vi.fn(),
  getUserModules: vi.fn(),
  isPlatformUser: vi.fn(),
  buildScopedReport: vi.fn(),
  sendReportEmail: vi.fn(),
}));
vi.mock("../../src/db/client.js", () => ({
  db: {
    select: () => ({ from: async () => state.rows }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        state.updates.push(values);
        const done = Object.assign(Promise.resolve([]), { returning: async () => (state.claim ? [{ id: "s1" }] : []) });
        return { where: () => done };
      },
    }),
  },
}));
vi.mock("../../src/services/auth.service.js", () => ({ findUserById: mocks.findUserById }));
vi.mock("../../src/services/userModules.service.js", () => ({ getUserModules: mocks.getUserModules }));
vi.mock("../../src/services/platform.service.js", () => ({ isPlatformUser: mocks.isPlatformUser }));
vi.mock("../../src/services/reportScope.js", () => ({ buildScopedReport: mocks.buildScopedReport }));
vi.mock("../../src/services/reportsExcel.js", () => ({ reportToXlsx: async () => Buffer.from("x") }));
vi.mock("../../src/services/email.service.js", () => ({ canEmailLoginCodes: () => true, sendReportEmail: mocks.sendReportEmail }));

const { lastPeriod, sendDueReports } = await import("../../src/services/reportSchedule.service.js");

describe("automatic reports", () => {
  // A Monday, 08:00 in Italy.
  const monday = new Date("2026-12-07T07:00:00Z");
  const schedule = { id: "s1", userId: "u1", reportType: "uso-diario", frequency: "weekly", lastPeriod: "2026-11-23", failures: 0 };

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    Object.assign(state, { rows: [{ ...schedule }], updates: [], claim: true });
    mocks.findUserById.mockResolvedValue({ id: "u1", orgId: "org-1", role: "viewer", allowedArea: "DHL", email: "a@b.it", language: "it" });
    mocks.getUserModules.mockResolvedValue(["historial"]);
    mocks.buildScopedReport.mockResolvedValue({ title: "Uso giornaliero", rows: [] });
    mocks.sendReportEmail.mockResolvedValue(true);
  });

  it("takes the last whole day, week or month", () => {
    expect(lastPeriod("daily", "2026-12-07")).toEqual({ from: "2026-12-06", to: "2026-12-06" });
    expect(lastPeriod("weekly", "2026-12-07")).toEqual({ from: "2026-11-30", to: "2026-12-06" });
    expect(lastPeriod("weekly", "2026-12-13")).toEqual({ from: "2026-11-30", to: "2026-12-06" });
    expect(lastPeriod("monthly", "2027-01-02")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
  });

  it("sends what is due, limited to what the person sees", async () => {
    expect(await sendDueReports(monday)).toBe(1);
    expect(mocks.buildScopedReport).toHaveBeenCalledWith("uso-diario", { from: "2026-11-30", to: "2026-12-06", orgId: "org-1", allowedArea: "DHL", everyone: false, language: "it", fleetGroup: undefined, vehicleIds: undefined });
    expect(mocks.sendReportEmail.mock.calls[0]![0]).toBe("a@b.it");
    expect(state.updates).toEqual([{ lastPeriod: "2026-11-30" }, { failures: 0 }]);
  });

  it("sends nothing before 7 in Italy, nor a period already sent or claimed by another run", async () => {
    expect(await sendDueReports(new Date("2026-12-07T05:00:00Z"))).toBe(0);
    state.rows = [{ ...schedule, lastPeriod: "2026-11-30" }];
    expect(await sendDueReports(monday)).toBe(0);
    state.rows = [{ ...schedule }];
    state.claim = false;
    expect(await sendDueReports(monday)).toBe(0);
    expect(mocks.sendReportEmail).not.toHaveBeenCalled();
  });

  it("tries again after a failed send, and gives the period up after the third", async () => {
    mocks.sendReportEmail.mockResolvedValue(false);
    await sendDueReports(monday);
    expect(state.updates.at(-1)).toEqual({ failures: 1, lastPeriod: "2026-11-23" });
    state.rows = [{ ...schedule, failures: 2 }];
    await sendDueReports(monday);
    expect(state.updates.at(-1)).toEqual({ failures: 0 });
  });

  it("sends nothing to someone who no longer has the history", async () => {
    mocks.getUserModules.mockResolvedValue(["mapa"]);
    await sendDueReports(monday);
    expect(mocks.sendReportEmail).not.toHaveBeenCalled();
  });
});
