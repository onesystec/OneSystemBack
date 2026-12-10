import { logger } from "../config/logger.js";
import { db } from "../db/client.js";
import { speedCameras, type SpeedCamera } from "../db/schema/index.js";
import { bearingDeg, headingMatches } from "./speedCameraRoad.js";
import { PointGrid, segmentLengthMeters, segmentPointDistance } from "./tollGeometry.js";

/**
 * The fixed speed cameras a route went past, worked out from its own positions when it is asked for (nothing is stored). Cameras
 * live in memory (~5,000 rows), so a route costs no DB query beyond the first.
 */

// A camera node sits at the roadside and a GPS fix is a few metres off: this keeps the cameras of the carriageway driven and
// leaves out those of a parallel road or of the opposite carriageway of a motorway.
const DETECTION_RADIUS_M = 30;
// Two reports further apart than this say nothing reliable about the road in between.
const MAX_GAP_MS = 10 * 60_000;
// A parked vehicle's GPS jitter must not count as driving past a camera next to it.
const MIN_AVG_SPEED_MS = 5 / 3.6;
// The same camera twice inside this window is one pass (queues, GPS bursts, a stop right after it).
const DEDUPE_WINDOW_MS = 10 * 60_000;
const CAMERA_CACHE_TTL_MS = 6 * 60 * 60_000;
// Grid search padding (degrees): detection radius at any Italian latitude.
const GRID_MARGIN_DEG = 0.001;
// The heading of a stretch is only trusted when it is long enough for GPS noise not to turn it, and short enough not to cut a curve.
const HEADING_MIN_SEGMENT_M = 20;
const HEADING_MAX_SEGMENT_M = 1000;

export interface CameraTrackPoint {
  lat: number;
  lng: number;
  ts: Date;
}

export interface CameraHit {
  camera: SpeedCamera;
  ts: Date;
  distanceM: number;
}

/** Pure: which cameras does the track go past, in time order. */
export function findCameraHits(points: CameraTrackPoint[], grid: PointGrid<SpeedCamera>): CameraHit[] {
  const hits: CameraHit[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const dtMs = b.ts.getTime() - a.ts.getTime();
    if (dtMs <= 0 || dtMs > MAX_GAP_MS) continue;
    const lengthM = segmentLengthMeters(a, b);
    if (lengthM / (dtMs / 1000) < MIN_AVG_SPEED_MS) continue;
    const trusted = lengthM >= HEADING_MIN_SEGMENT_M && lengthM <= HEADING_MAX_SEGMENT_M;
    const heading = trusted ? bearingDeg(a, b) : null;

    for (const camera of grid.near(a, b, GRID_MARGIN_DEG)) {
      const { distanceM, t } = segmentPointDistance(a, b, camera);
      if (distanceM > DETECTION_RADIUS_M) continue;
      // Near is not enough: the road that crosses under a motorway, or its other carriageway, is also within a few metres of the camera.
      // Where the road the camera watches is known (see speedCameraRoad.ts), the vehicle must be driving along it, the right way.
      if (heading !== null && typeof camera.heading === "number" && !headingMatches({ heading: camera.heading, oneway: camera.oneway ?? false }, heading)) continue;
      hits.push({ camera, ts: new Date(a.ts.getTime() + t * dtMs), distanceM });
    }
  }

  hits.sort((x, y) => x.ts.getTime() - y.ts.getTime());
  // Consecutive segments share their end point, so one pass can match twice: keep the closest approach.
  const merged: CameraHit[] = [];
  for (const hit of hits) {
    const existing = [...merged]
      .reverse()
      .find((m) => m.camera.id === hit.camera.id && hit.ts.getTime() - m.ts.getTime() <= DEDUPE_WINDOW_MS);
    if (!existing) merged.push(hit);
    else if (hit.distanceM < existing.distanceM) Object.assign(existing, hit);
  }
  return merged;
}

let cameraCache: { grid: PointGrid<SpeedCamera>; loadedAt: number } | undefined;

/** For tests: forget the cameras read so far. */
export function clearSpeedCameraCache(): void {
  cameraCache = undefined;
}

async function getCameraGrid(): Promise<PointGrid<SpeedCamera>> {
  if (cameraCache && Date.now() - cameraCache.loadedAt < CAMERA_CACHE_TTL_MS) return cameraCache.grid;
  const rows = await db.select().from(speedCameras);
  cameraCache = { grid: new PointGrid(rows), loadedAt: Date.now() };
  return cameraCache.grid;
}

let lastEmptyWarningAt = 0;

export async function speedCameraHitsOfRoute(points: CameraTrackPoint[]): Promise<CameraHit[]> {
  const valid = points.filter((p) => !(p.lat === 0 && p.lng === 0)).sort((a, b) => a.ts.getTime() - b.ts.getTime());
  if (valid.length === 0) return [];
  const grid = await getCameraGrid();
  if (grid.size === 0) {
    if (Date.now() - lastEmptyWarningAt > 60 * 60_000) {
      lastEmptyWarningAt = Date.now();
      logger.warn("speed_cameras is empty: no camera to match a route against (run `npm run seed:speedcams`)");
    }
    return [];
  }
  return findCameraHits(valid, grid);
}
