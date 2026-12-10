import { describe, expect, it } from "vitest";
import { findCameraHits } from "../../src/services/speedCameraDetection.service.js";
import { angleDiffDeg, bearingDeg, headingMatches, roadOfCamera, type OsmWay } from "../../src/services/speedCameraRoad.js";
import { PointGrid } from "../../src/services/tollGeometry.js";

const M = 111_320;
const LAT = 45.5;
const LNG = 9.2;
const mLng = M * Math.cos((LAT * Math.PI) / 180);
const base = { id: "c1", osmKey: "1", lat: LAT, lng: LNG, maxspeed: 130, name: null };
const at = (northM: number, eastM: number, seconds: number) => ({ lat: LAT + northM / M, lng: LNG + eastM / mLng, ts: new Date(Date.UTC(2026, 11, 2, 10, 0, seconds)) });
const hitsFor = (camera: typeof base & { heading?: number | null; oneway?: boolean | null }, track: ReturnType<typeof at>[]) =>
  findCameraHits(track, new PointGrid([{ heading: null, oneway: null, ...camera }])).length;

// 200 m long stretches through the camera, at 80 km/h.
const east = [at(0, -100, 0), at(0, 100, 9)];
const west = [at(0, 100, 0), at(0, -100, 9)];
const north = [at(-100, 0, 0), at(100, 0, 9)];

describe("speed cameras and the road they watch", () => {
  it("a camera whose road is unknown is passed by any heading", () => {
    expect(hitsFor(base, east)).toBe(1);
    expect(hitsFor(base, north)).toBe(1);
  });

  it("a camera over a one-way road is passed only going its way", () => {
    const cam = { ...base, heading: 90, oneway: true };
    expect(hitsFor(cam, east)).toBe(1);
    expect(hitsFor(cam, west)).toBe(0); // the other carriageway
    expect(hitsFor(cam, north)).toBe(0); // the road crossing under it
  });

  it("a camera over a two-way road is passed going either way, not crossing", () => {
    const cam = { ...base, heading: 90, oneway: false };
    expect(hitsFor(cam, east)).toBe(1);
    expect(hitsFor(cam, west)).toBe(1);
    expect(hitsFor(cam, north)).toBe(0);
  });

  it("a stretch too short to give a heading is not judged by it", () => {
    const cam = { ...base, heading: 90, oneway: true };
    expect(hitsFor(cam, [at(-5, 0, 0), at(5, 0, 3)])).toBe(1);
  });
});

describe("the road of a camera", () => {
  const way = (id: number, tags: Record<string, string>, from: [number, number], to: [number, number]): OsmWay => ({
    id,
    nodes: [id * 10, id * 10 + 1],
    geometry: [
      { lat: from[0], lon: from[1] },
      { lat: to[0], lon: to[1] },
    ],
    tags,
  });
  const camera = { id: 7, lat: LAT, lon: LNG, maxspeed: 130 };

  it("measures bearings and angles", () => {
    expect(Math.round(bearingDeg({ lat: 0, lng: 0 }, { lat: 1, lng: 0 }))).toBe(0);
    expect(Math.round(bearingDeg({ lat: 0, lng: 0 }, { lat: 0, lng: 1 }))).toBe(90);
    expect(angleDiffDeg(350, 10)).toBe(20);
    expect(headingMatches({ heading: 90, oneway: true }, 270)).toBe(false);
    expect(headingMatches({ heading: 90, oneway: false }, 270)).toBe(true);
  });

  it("takes the direction of a motorway carriageway, one-way by default", () => {
    const motorway = way(1, { highway: "motorway", maxspeed: "130" }, [LAT, LNG - 0.002], [LAT, LNG + 0.002]);
    expect(roadOfCamera(camera, [motorway])).toEqual({ heading: 90, oneway: true });
  });

  it("turns the heading round for oneway=-1 and leaves two-way roads two-way", () => {
    const reversed = way(2, { highway: "primary", oneway: "-1" }, [LAT, LNG - 0.002], [LAT, LNG + 0.002]);
    expect(roadOfCamera(camera, [reversed])).toEqual({ heading: 270, oneway: true });
    const plain = way(3, { highway: "secondary" }, [LAT - 0.002, LNG], [LAT + 0.002, LNG]);
    expect(roadOfCamera(camera, [plain])).toEqual({ heading: 0, oneway: false });
  });

  it("prefers the road with the camera's own limit over a nearer crossing road", () => {
    const motorway = way(1, { highway: "motorway", maxspeed: "130" }, [LAT + 0.0001, LNG - 0.002], [LAT + 0.0001, LNG + 0.002]);
    const crossing = way(4, { highway: "residential" }, [LAT - 0.002, LNG], [LAT + 0.002, LNG]);
    expect(roadOfCamera(camera, [crossing, motorway])).toEqual({ heading: 90, oneway: true });
  });

  it("finds no road when none is beside the camera", () => {
    const far = way(5, { highway: "primary" }, [LAT + 0.01, LNG - 0.002], [LAT + 0.01, LNG + 0.002]);
    expect(roadOfCamera(camera, [far])).toBeNull();
  });
});
