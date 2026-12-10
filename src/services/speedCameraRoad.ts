import { segmentPointDistance, type GeoPoint } from "./tollGeometry.js";

/**
 * Which road a speed camera watches and which way its traffic goes, worked out from the OSM ways beside it (used by the seed, scripts/seedSpeedCameras.ts,
 * and by detection). A camera over a motorway must not catch the road that crosses under it, nor the other carriageway.
 */

export interface OsmWay {
  id: number;
  nodes: number[];
  geometry: Array<{ lat: number; lon: number }>;
  tags: Record<string, string>;
}

export interface CameraRoad {
  /** Degrees clockwise from north, 0-359: the way the camera's traffic travels (for a two-way road, one of its two ways). */
  heading: number;
  oneway: boolean;
}

/** A way further than this from the camera node is not the one it watches (the node sits at the roadside). */
export const ROAD_RADIUS_M = 30;
/** How far a vehicle's heading may be from the camera's road and still count as driving along it. */
export const HEADING_TOLERANCE_DEG = 45;

const CLASS_RANK = [
  "motorway",
  "motorway_link",
  "trunk",
  "trunk_link",
  "primary",
  "primary_link",
  "secondary",
  "secondary_link",
  "tertiary",
  "tertiary_link",
  "unclassified",
  "residential",
];

/** Degrees clockwise from north of the move from a to b. */
export function bearingDeg(a: GeoPoint, b: GeoPoint): number {
  const dy = b.lat - a.lat;
  const dx = (b.lng - a.lng) * Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
  return (Math.atan2(dx, dy) * (180 / Math.PI) + 360) % 360;
}

/** Smallest angle between two headings, 0-180. */
export function angleDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Does a vehicle going `vehicleHeading` drive along the road the camera watches? */
export function headingMatches(road: CameraRoad, vehicleHeading: number): boolean {
  const along = angleDiffDeg(vehicleHeading, road.heading);
  if (along <= HEADING_TOLERANCE_DEG) return true;
  return !road.oneway && 180 - along <= HEADING_TOLERANCE_DEG;
}

/** The OSM rules: oneway=yes/-1, and motorways and roundabouts are one-way unless said otherwise. Returns 1 forward, -1 reversed, 0 two-way. */
function onewayDirection(tags: Record<string, string>): 1 | -1 | 0 {
  const v = tags.oneway;
  if (v === "-1" || v === "reverse") return -1;
  if (v === "yes" || v === "true" || v === "1") return 1;
  if (v === "no") return 0;
  if (tags.highway === "motorway" || tags.highway === "motorway_link" || tags.junction === "roundabout" || tags.junction === "circular") return 1;
  return 0;
}

function parseMaxspeed(raw: string | undefined): number | null {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) ? n : null;
}

function isBefore(a: number[], b: number[]): boolean {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]!;
  }
  return false;
}

/**
 * The road of one camera among the ways found around it: the one with the camera's own limit if any, else the one the camera is mapped on
 * (or right beside), the most important class and the nearest. Null when no way is within ROAD_RADIUS_M.
 */
export function roadOfCamera(camera: { id: number; lat: number; lon: number; maxspeed: number | null }, ways: OsmWay[]): CameraRoad | null {
  const p: GeoPoint = { lat: camera.lat, lng: camera.lon };
  let best: { key: number[]; road: CameraRoad } | null = null;

  for (const way of ways) {
    if (way.geometry.length < 2) continue;
    let nearest = Infinity;
    let heading = 0;
    for (let i = 1; i < way.geometry.length; i++) {
      const a = { lat: way.geometry[i - 1]!.lat, lng: way.geometry[i - 1]!.lon };
      const b = { lat: way.geometry[i]!.lat, lng: way.geometry[i]!.lon };
      const { distanceM } = segmentPointDistance(a, b, p);
      if (distanceM < nearest) {
        nearest = distanceM;
        heading = bearingDeg(a, b);
      }
    }
    if (nearest > ROAD_RADIUS_M) continue;

    const direction = onewayDirection(way.tags);
    const road: CameraRoad = { heading: Math.round(direction === -1 ? (heading + 180) % 360 : heading) % 360, oneway: direction !== 0 };
    const limit = parseMaxspeed(way.tags.maxspeed);
    const rank = CLASS_RANK.indexOf(way.tags.highway ?? "");
    const key = [
      camera.maxspeed !== null && limit === camera.maxspeed ? 0 : 1,
      way.nodes.includes(camera.id) || nearest <= 3 ? 0 : 1,
      rank === -1 ? CLASS_RANK.length : rank,
      nearest,
    ];
    if (!best || isBefore(key, best.key)) best = { key, road };
  }
  return best?.road ?? null;
}

/** The ways near a point, found without comparing it with all of them: they are filed in ~1 km cells by each of their vertices. */
export class WayIndex {
  private readonly cells = new Map<string, OsmWay[]>();

  constructor(ways: OsmWay[]) {
    for (const way of ways) {
      for (const g of way.geometry) {
        const key = WayIndex.key(g.lat, g.lon);
        const bucket = this.cells.get(key);
        if (!bucket) this.cells.set(key, [way]);
        else if (bucket[bucket.length - 1] !== way) bucket.push(way);
      }
    }
  }

  private static key(lat: number, lon: number, dLat = 0, dLon = 0): string {
    return `${Math.floor(lat * 100) + dLat}:${Math.floor(lon * 100) + dLon}`;
  }

  near(lat: number, lon: number): OsmWay[] {
    const found = new Set<OsmWay>();
    for (const dLat of [-1, 0, 1]) {
      for (const dLon of [-1, 0, 1]) {
        for (const way of this.cells.get(WayIndex.key(lat, lon, dLat, dLon)) ?? []) found.add(way);
      }
    }
    return [...found];
  }
}
