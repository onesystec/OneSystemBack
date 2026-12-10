import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  billingMonth,
  chunkPiece,
  decodePolyline,
  encodePolyline,
  preparePieces,
  snapWith,
  type ChunkSnap,
  type SnapConfig,
  type SnapStore,
} from "../../src/services/roadSnap.service.js";

const M = 111_320;
const track = (n: number, stepM = 80): Array<{ lat: number; lng: number; ts: Date }> =>
  Array.from({ length: n }, (_, i) => ({ lat: 45.5 + (i * stepM) / M, lng: 9.2, ts: new Date(Date.UTC(2026, 11, 2, 10, 0, i * 10)) }));

/** Google's reply for a chunk: every report put on a road a hair north of it, no interpolated vertices. */
const reply = (chunk: Array<{ lat: number; lng: number }>): ChunkSnap => ({
  vertices: chunk.map((p): [number, number] => [p.lat + 0.00001, p.lng]),
  anchors: chunk.map((_, i): [number, number] => [i, i]),
});

let saved: Map<string, ChunkSnap>;
let used: number;
let limit: number;
let asked: number;
let store: SnapStore;
let config: SnapConfig;

beforeEach(() => {
  saved = new Map();
  used = 0;
  limit = 4500;
  asked = 0;
  store = {
    load: async (keys) => new Map(keys.filter((k) => saved.has(k)).map((k) => [k, saved.get(k)!])),
    save: async (key, snap) => void saved.set(key, snap),
    reserve: async (count) => {
      if (used + count > limit) return false;
      used += count;
      return true;
    },
  };
  config = {
    apiKey: "test-key",
    ask: async (chunk) => {
      asked++;
      return reply(chunk);
    },
  };
});

describe("polylines", () => {
  it("round-trips coordinates", () => {
    const pts: Array<[number, number]> = [
      [45.50001, 9.20002],
      [45.5123, 9.1987],
      [-33.86, 151.2],
    ];
    expect(decodePolyline(encodePolyline(pts))).toEqual(pts);
  });
});

describe("preparing a route", () => {
  it("drops the repeats of a stop and splits the route where there is a gap", () => {
    const moving = track(5);
    const stop = [{ ...moving[4]!, ts: new Date(moving[4]!.ts.getTime() + 5000) }, { ...moving[4]!, ts: new Date(moving[4]!.ts.getTime() + 9000) }];
    const later = track(4).map((p) => ({ ...p, ts: new Date(p.ts.getTime() + 3600_000) }));
    const pieces = preparePieces([...moving, ...stop, ...later]);
    expect(pieces).toHaveLength(2);
    expect(pieces[0]).toHaveLength(5);
  });

  it("chunks in 100s, each starting on the last point of the one before", () => {
    const chunks = chunkPiece(track(250));
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 52]);
    expect(chunks[1]![0]).toBe(chunks[0]![99]);
  });

  it("bills by the Pacific month", () => {
    expect(billingMonth(new Date("2026-12-01T03:00:00Z"))).toBe("2026-11");
    expect(billingMonth(new Date("2026-12-01T09:00:00Z"))).toBe("2026-12");
  });
});

describe("snapping a route", () => {
  it("does nothing without a key", async () => {
    config.apiKey = undefined;
    expect(await snapWith(track(10), store, config)).toEqual({ snapped: false, reason: "disabled" });
    expect(asked).toBe(0);
  });

  it("asks once per chunk and keeps the answers, so the second time costs nothing", async () => {
    const first = await snapWith(track(150), store, config);
    expect(first.snapped).toBe(true);
    expect(asked).toBe(2);
    expect(used).toBe(2);
    const again = await snapWith(track(150), store, config);
    expect(again).toEqual(first);
    expect(asked).toBe(2);
    expect(used).toBe(2);
  });

  it("reuses the chunks already kept when a route grows (today's route)", async () => {
    await snapWith(track(150), store, config); // two chunks
    await snapWith(track(190), store, config); // the first is the same, the second has grown: one new request
    expect(asked).toBe(2 + 1);
  });

  it("anchors each report to a vertex, with no repeat where chunks join", async () => {
    const result = await snapWith(track(150), store, config);
    if (!result.snapped) throw new Error("not snapped");
    expect(decodePolyline(result.vertices)).toHaveLength(150);
    expect(result.anchors).toHaveLength(150);
    expect(result.anchors.at(-1)![1]).toBe(149);
  });

  it("stops at the monthly cap and asks Google nothing", async () => {
    limit = 1;
    expect(await snapWith(track(150), store, config)).toEqual({ snapped: false, reason: "budget" });
    expect(asked).toBe(0);
    expect(used).toBe(0);
  });

  it("does not ask for a route too long to afford", async () => {
    expect(await snapWith(track(4200, 40), store, config)).toEqual({ snapped: false, reason: "too-long" });
    expect(asked).toBe(0);
  });

  it("says error and keeps nothing when Google fails", async () => {
    config.ask = async () => {
      throw new Error("Roads API HTTP 403");
    };
    expect(await snapWith(track(20), store, config)).toEqual({ snapped: false, reason: "error" });
    expect(saved.size).toBe(0);
  });

  it("draws a chunk Google found no road for with its own points, and keeps that", async () => {
    config.ask = async () => ({ vertices: [], anchors: [] });
    const result = await snapWith(track(10), store, config);
    if (!result.snapped) throw new Error("not snapped");
    expect(decodePolyline(result.vertices)).toHaveLength(10);
  });
});

describe("silences of a route", () => {
  // Two stretches of driving with the vehicle quiet in between: 30 minutes and 4 km.
  const withSilence = () => {
    const before = track(5);
    const after = track(5).map((p, i) => ({ ...p, lat: 45.5 + (4 * 1000 + i * 80) / M + 0.05, ts: new Date(p.ts.getTime() + 30 * 60_000) }));
    return [...before, ...after];
  };
  const road = (from: { lat: number; lng: number }, to: { lat: number; lng: number }): Array<[number, number]> => [
    [from.lat, from.lng],
    [(from.lat + to.lat) / 2, 9.21],
    [to.lat, to.lng],
  ];
  let routesAsked: number;
  let bridgesUsed: number;
  let bridgeLimit: number;

  beforeEach(() => {
    routesAsked = 0;
    bridgesUsed = 0;
    bridgeLimit = 5000;
    store.reserveBridges = async (count) => {
      if (bridgesUsed + count > bridgeLimit) return false;
      bridgesUsed += count;
      return true;
    };
    config.askRoute = async (from, to) => {
      routesAsked++;
      return road(from, to);
    };
  });

  it("draws the road between where the reports stopped and came back, and marks it as a guess", async () => {
    const result = await snapWith(withSilence(), store, config);
    if (!result.snapped) throw new Error("not snapped");
    const line = decodePolyline(result.vertices);
    expect(routesAsked).toBe(1);
    expect(result.estimated).toHaveLength(1);
    const [from, to] = result.estimated[0]!;
    expect(to - from).toBe(4); // the 3 vertices of the road plus the step into the next report
    expect(line).toHaveLength(10 + 3);
    expect(result.anchors).toHaveLength(10);
  });

  it("keeps the road, so the same route a second time costs nothing", async () => {
    await snapWith(withSilence(), store, config);
    await snapWith(withSilence(), store, config);
    expect(routesAsked).toBe(1);
    expect(bridgesUsed).toBe(1);
  });

  it("leaves a straight, marked line when the cap of the month is reached", async () => {
    bridgeLimit = 0;
    const result = await snapWith(withSilence(), store, config);
    if (!result.snapped) throw new Error("not snapped");
    expect(routesAsked).toBe(0);
    expect(result.estimated).toHaveLength(1);
    expect(result.estimated[0]![1] - result.estimated[0]![0]).toBe(1);
    expect(decodePolyline(result.vertices)).toHaveLength(10);
  });

  it("leaves the silence straight when Google cannot give the road, without losing the route", async () => {
    config.askRoute = async () => {
      throw new Error("Routes API HTTP 403");
    };
    const result = await snapWith(withSilence(), store, config);
    expect(result.snapped).toBe(true);
    if (result.snapped) expect(result.estimated).toHaveLength(1);
  });

  it("does not guess a road over a silence of hours", async () => {
    const late = withSilence().map((p, i) => (i >= 5 ? { ...p, ts: new Date(p.ts.getTime() + 5 * 3600_000) } : p));
    const result = await snapWith(late, store, config);
    if (!result.snapped) throw new Error("not snapped");
    expect(routesAsked).toBe(0);
    expect(result.estimated).toHaveLength(1);
  });
});
