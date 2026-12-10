import { createHash } from "node:crypto";
import { eq, inArray, lt, sql } from "drizzle-orm";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { db } from "../db/client.js";
import { roadSnapChunks, roadSnapUsage } from "../db/schema/index.js";
import { segmentLengthMeters, type GeoPoint } from "./tollGeometry.js";

/**
 * A route drawn on the streets instead of with straight lines between reports (a roundabout is driven round, not crossed), with Google's
 * Roads API "Snap to Roads". It costs money past 5,000 requests a month, so:
 *  - it only runs when Storico asks for a route (GET /vehicles/:id/snapped-route), never in the background;
 *  - every answer is kept (road_snap_chunks) under a hash of what was asked, so a route is paid for once;
 *  - a monthly cap (ROAD_SNAP_MONTHLY_LIMIT) is kept in road_snap_usage; once reached, nothing is asked until next month and the
 *    caller draws straight lines as before.
 */

export interface SnapPoint extends GeoPoint {
  ts: Date;
}

export type SnapResult =
  | {
      snapped: true;
      /** The street-following line as a Google encoded polyline. */
      vertices: string;
      /** [time of a report in ms, index of its vertex in the line], ascending. */
      anchors: Array<[number, number]>;
    }
  | { snapped: false; reason: "disabled" | "budget" | "too-long" | "no-data" | "error" };

/** The Roads API takes at most 100 points a request. */
export const CHUNK_SIZE = 100;
/** A route with more points than this (after dropping those of a stop) is not asked for: it would use too much of the month. */
export const MAX_POINTS = 3000;
// A vehicle standing still reports the same place over and over: those reports add cost and nothing to the line.
const MIN_STEP_M = 15;
// Over a gap like this the reports say nothing about the road in between: the line is not asked to follow one.
const MAX_GAP_MS = 15 * 60_000;
const MAX_GAP_M = 1500;
const CACHE_KEEP_DAYS = 60;
const REQUEST_TIMEOUT_MS = 10_000;
const METHOD_VERSION = "v1";

/** Reports in time order without the repeats of a stop, split into pieces where there is a gap. */
export function preparePieces(points: SnapPoint[]): SnapPoint[][] {
  const valid = points.filter((p) => !(p.lat === 0 && p.lng === 0)).sort((a, b) => a.ts.getTime() - b.ts.getTime());
  const pieces: SnapPoint[][] = [];
  let current: SnapPoint[] = [];
  for (const p of valid) {
    const last = current[current.length - 1];
    if (last) {
      const step = segmentLengthMeters(last, p);
      if (p.ts.getTime() - last.ts.getTime() > MAX_GAP_MS || step > MAX_GAP_M) {
        if (current.length >= 2) pieces.push(current);
        current = [];
      } else if (step < MIN_STEP_M) {
        continue;
      }
    }
    current.push(p);
  }
  if (current.length >= 2) pieces.push(current);
  return pieces;
}

/** Chunks of at most CHUNK_SIZE points; each shares its first point with the last of the one before, so the lines join. */
export function chunkPiece<T>(piece: T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < piece.length - 1; start += CHUNK_SIZE - 1) {
    chunks.push(piece.slice(start, start + CHUNK_SIZE));
  }
  return chunks;
}

export function chunkKey(chunk: GeoPoint[]): string {
  const text = chunk.map((p) => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join("|");
  return createHash("sha1").update(`${METHOD_VERSION}|${text}`).digest("hex");
}

/** Google's encoded polyline format (precision 5). */
export function encodePolyline(points: Array<[number, number]>): string {
  let out = "";
  let prevLat = 0;
  let prevLng = 0;
  const put = (value: number) => {
    let v = value < 0 ? ~(value << 1) : value << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [lat, lng] of points) {
    const la = Math.round(lat * 1e5);
    const ln = Math.round(lng * 1e5);
    put(la - prevLat);
    put(ln - prevLng);
    prevLat = la;
    prevLng = ln;
  }
  return out;
}

export function decodePolyline(text: string): Array<[number, number]> {
  const points: Array<[number, number]> = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const read = (): number => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = text.charCodeAt(i++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < text.length) {
    lat += read();
    lng += read();
    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}

/** The month Google bills in: Pacific time. */
export function billingMonth(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit" }).formatToParts(now);
  return `${parts.find((p) => p.type === "year")!.value}-${parts.find((p) => p.type === "month")!.value}`;
}

/** Takes `count` requests from the month's cap, all or none. False when they do not fit. */
export async function reserveRequests(count: number, limit = env.ROAD_SNAP_MONTHLY_LIMIT, now = new Date()): Promise<boolean> {
  if (count <= 0) return true;
  const month = billingMonth(now);
  await db.insert(roadSnapUsage).values({ month, requests: 0 }).onConflictDoNothing();
  const taken = await db
    .update(roadSnapUsage)
    .set({ requests: sql`${roadSnapUsage.requests} + ${count}` })
    .where(sql`${roadSnapUsage.month} = ${month} and ${roadSnapUsage.requests} + ${count} <= ${limit}`)
    .returning({ requests: roadSnapUsage.requests });
  return taken.length > 0;
}

export interface ChunkSnap {
  vertices: Array<[number, number]>;
  /** [index of the report in the chunk, index of its vertex]. */
  anchors: Array<[number, number]>;
}

/** Where the answers are kept and the month's cap is counted: the database, or a fake in tests. */
export interface SnapStore {
  load(keys: string[]): Promise<Map<string, ChunkSnap>>;
  save(key: string, snap: ChunkSnap): Promise<void>;
  /** Takes `count` requests from the month's cap, all or none. False when they do not fit. */
  reserve(count: number): Promise<boolean>;
}

export interface SnapConfig {
  apiKey: string | undefined;
  ask: (chunk: GeoPoint[], apiKey: string) => Promise<ChunkSnap>;
}

let warnedAt = 0;

async function askGoogle(chunk: GeoPoint[], apiKey: string): Promise<ChunkSnap> {
  const path = chunk.map((p) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`).join("|");
  const url = `https://roads.googleapis.com/v1/snapToRoads?interpolate=true&path=${encodeURIComponent(path)}&key=${apiKey}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body = (await res.json().catch(() => ({}))) as {
    snappedPoints?: Array<{ location: { latitude: number; longitude: number }; originalIndex?: number }>;
    error?: { status?: string; message?: string };
  };
  if (!res.ok) {
    // Say it once an hour: a key not yet allowed to use the Roads API fails every request the same way.
    if (Date.now() - warnedAt > 60 * 60_000) {
      warnedAt = Date.now();
      logger.warn({ status: res.status, google: body.error?.status }, "Roads API snapToRoads failed");
    }
    throw new Error(`Roads API HTTP ${res.status}`);
  }
  const snapped = body.snappedPoints ?? [];
  const vertices = snapped.map((s): [number, number] => [s.location.latitude, s.location.longitude]);
  const anchors: Array<[number, number]> = [];
  snapped.forEach((s, vertex) => {
    if (s.originalIndex !== undefined) anchors.push([s.originalIndex, vertex]);
  });
  return { vertices, anchors };
}

const dbStore: SnapStore = {
  async load(keys) {
    const found = new Map<string, ChunkSnap>();
    if (keys.length === 0) return found;
    for (const row of await db.select().from(roadSnapChunks).where(inArray(roadSnapChunks.key, keys))) {
      found.set(row.key, { vertices: decodePolyline(row.vertices), anchors: row.anchors });
    }
    return found;
  },
  async save(key, snap) {
    await db.insert(roadSnapChunks).values({ key, vertices: encodePolyline(snap.vertices), anchors: snap.anchors }).onConflictDoNothing();
    void purgeOld().catch(() => undefined);
  },
  reserve: (count) => reserveRequests(count),
};

const inFlight = new Map<string, Promise<SnapResult>>();
let lastPurgeAt = 0;

async function purgeOld(): Promise<void> {
  if (Date.now() - lastPurgeAt < 60 * 60_000) return;
  lastPurgeAt = Date.now();
  await db.delete(roadSnapChunks).where(lt(roadSnapChunks.createdAt, new Date(Date.now() - CACHE_KEEP_DAYS * 86_400_000)));
}

/**
 * The route of `points` on the streets. `cacheId` only names the request, to share the work of two identical ones arriving together.
 * Never throws: when it cannot (no key, cap reached, Google fails) it says why and the caller keeps drawing straight lines.
 */
export function snapRoute(points: SnapPoint[], cacheId: string): Promise<SnapResult> {
  const pending = inFlight.get(cacheId);
  if (pending) return pending;
  const work = snapWith(points, dbStore, { apiKey: env.GOOGLE_ROADS_API_KEY, ask: askGoogle });
  inFlight.set(cacheId, work);
  void work.finally(() => inFlight.delete(cacheId));
  return work;
}

export async function snapWith(points: SnapPoint[], store: SnapStore, config: SnapConfig): Promise<SnapResult> {
  try {
    return await doSnap(points, store, config);
  } catch (err) {
    logger.error({ err }, "Snapping a route to the roads failed");
    return { snapped: false, reason: "error" };
  }
}

async function doSnap(points: SnapPoint[], store: SnapStore, config: SnapConfig): Promise<SnapResult> {
  if (!config.apiKey) return { snapped: false, reason: "disabled" };
  const pieces = preparePieces(points);
  if (pieces.length === 0) return { snapped: false, reason: "no-data" };
  if (pieces.reduce((n, p) => n + p.length, 0) > MAX_POINTS) return { snapped: false, reason: "too-long" };

  const chunks = pieces.flatMap((piece) => chunkPiece(piece));
  const keys = chunks.map((c) => chunkKey(c));
  const known = await store.load([...new Set(keys)]);

  const missing = [...new Set(keys.filter((k) => !known.has(k)))];
  if (missing.length > 0) {
    if (!(await store.reserve(missing.length))) return { snapped: false, reason: "budget" };
    const byKey = new Map(chunks.map((c, i) => [keys[i]!, c]));
    for (const key of missing) {
      const chunk = byKey.get(key)!;
      let snap = await config.ask(chunk, config.apiKey);
      // Google found no road for the chunk: it is drawn straight, as before, and that is kept too.
      if (snap.vertices.length === 0) snap = { vertices: chunk.map((p): [number, number] => [p.lat, p.lng]), anchors: chunk.map((_, i): [number, number] => [i, i]) };
      known.set(key, snap);
      await store.save(key, snap);
    }
  }

  const vertices: Array<[number, number]> = [];
  const anchors: Array<[number, number]> = [];
  chunks.forEach((chunk, c) => {
    const snap = known.get(keys[c]!)!;
    // A chunk starts on the last point of the one before: its first vertex is already there.
    const isJoin = c > 0 && chunk[0] === chunks[c - 1]![chunks[c - 1]!.length - 1];
    const first = snap.anchors.find(([i]) => i === 0);
    const drop = isJoin && first ? first[1] + 1 : 0;
    const offset = vertices.length - drop;
    vertices.push(...snap.vertices.slice(drop));
    for (const [i, v] of snap.anchors) {
      if (isJoin && i === 0) continue;
      const at = offset + v;
      if (at >= 0) anchors.push([chunk[i]!.ts.getTime(), at]);
    }
  });
  anchors.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { snapped: true, vertices: encodePolyline(vertices), anchors };
}
