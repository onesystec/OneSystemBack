import { getPositionHistory, type DeviceWindow } from "./position.service.js";
import { speedCameraHitsOfRoute, type CameraHit } from "./speedCameraDetection.service.js";

/**
 * The "red" speed cameras of a vehicle: the fixed cameras it went past faster than they allow, i.e. the possible fines. A pass is red
 * when the vehicle's speed was ABOVE the camera's limit (90 on a 90 camera is fine, 91 is red); a camera whose limit is not known, or
 * a pass with no report close enough in time to say how fast the vehicle was going, is not listed. The same rule as the Storico map.
 */

/** A report further than this from the moment of the pass says nothing about how fast the vehicle was going there. */
const MAX_GAP_MS = 2 * 60_000;
const PAGE_SIZE = 5000;
/** 50 pages = 250,000 reports: a month of a vehicle that never stops. Past that the answer says it is cut. */
const MAX_PAGES = 50;

export interface CameraFine {
  /** When the vehicle went past the camera. */
  ts: Date;
  cameraId: string;
  lat: number;
  lng: number;
  name: string | null;
  /** What the camera enforces, in km/h. */
  limitKmh: number;
  /** How fast the vehicle was going (the report nearest in time to the pass), in km/h. */
  speedKmh: number;
  overByKmh: number;
}

/** How fast the vehicle was going at `at`: the speed of the report nearest in time (null when none is close enough). */
export function speedNear(positions: ReadonlyArray<{ ts: Date; speed: number }>, at: Date): number | null {
  let best: { speed: number } | null = null;
  let bestGap = Infinity;
  for (const p of positions) {
    const gap = Math.abs(p.ts.getTime() - at.getTime());
    if (gap < bestGap) {
      best = p;
      bestGap = gap;
    }
  }
  return best && bestGap <= MAX_GAP_MS ? Math.round(best.speed) : null;
}

/** Pure: the red passes among the cameras a route went past, oldest first. */
export function redPasses(hits: readonly CameraHit[], positions: ReadonlyArray<{ ts: Date; speed: number }>): CameraFine[] {
  const fines: CameraFine[] = [];
  for (const hit of hits) {
    const limit = hit.camera.maxspeed;
    if (!limit) continue;
    const speed = speedNear(positions, hit.ts);
    if (speed === null || speed <= limit) continue;
    fines.push({
      ts: hit.ts,
      cameraId: hit.camera.id,
      lat: hit.camera.lat,
      lng: hit.camera.lng,
      name: hit.camera.name,
      limitKmh: limit,
      speedKmh: speed,
      overByKmh: speed - limit,
    });
  }
  return fines.sort((a, b) => a.ts.getTime() - b.ts.getTime());
}

export interface CameraFinesResult {
  fines: CameraFine[];
  /** True when the range was too dense to read to the end: ask for a shorter one. */
  truncated: boolean;
}

/** The red cameras of a vehicle between two moments. The reports are read newest first, a page at a time, so a long range is not cut at 5,000. */
export async function getCameraFines(windows: readonly DeviceWindow[], from: Date, to: Date): Promise<CameraFinesResult> {
  const found = new Map<string, CameraFine>();
  let cursor = to;
  let truncated = false;
  for (let page = 0; ; page++) {
    const reports = await getPositionHistory({ windows, from, to: cursor, limit: PAGE_SIZE });
    for (const fine of redPasses(await speedCameraHitsOfRoute(reports.map((p) => ({ lat: p.lat, lng: p.lng, ts: p.ts }))), reports)) {
      found.set(`${fine.cameraId}:${fine.ts.getTime()}`, fine);
    }
    if (reports.length < PAGE_SIZE) break;
    const oldest = reports[reports.length - 1]!.ts;
    // The next page starts at the oldest report of this one (the range end is inclusive), so the stretch between two pages is not lost.
    if (oldest.getTime() >= cursor.getTime()) break;
    if (page + 1 >= MAX_PAGES) {
      truncated = true;
      break;
    }
    cursor = oldest;
  }
  return { fines: [...found.values()].sort((a, b) => a.ts.getTime() - b.ts.getTime()), truncated };
}
