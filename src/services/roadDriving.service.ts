import { and, asc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { positions, vehicleRoadHourly, vehicleSpeedingStretches, vehicles } from "../db/schema/index.js";
import { roadLimitsForPointsAsync } from "./roadSpeed.service.js";
import { tollHitsOfRoute } from "./tollDetection.service.js";
import type { DeviceWindow } from "./position.service.js";
import { clipWindows, getAssignmentWindows } from "./vehicleAssignment.service.js";

/**
 * How each vehicle drove against the speed limit of the road under it, kept per vehicle and hour (vehicle_road_hourly) and per stretch
 * over the limit (vehicle_speeding_stretches). The positions are read once by a background job (jobs/roadDrivingScheduler.ts), matched to
 * the offline road-limit index, and only these small totals stay: "Stile di guida" adds them up for any window instead of walking
 * millions of positions on every request, and they outlive the positions (6 months; a week for Radius Velocity).
 *
 * The rules are the ones of the rest of the driving style (services/drivingStyle.service.ts): reports further apart than 2 minutes say
 * nothing about the road in between, an implied speed no vehicle reaches is a GPS jump, a vehicle is moving above 3 km/h, and a stretch
 * over the limit counts once and only when it lasts 10 seconds. A road with no limit in the map is not judged: it is not counted as over,
 * and the share of the driving that does have a limit is kept so a percentage can be read for what it is worth.
 */

const MAX_TRACKED_GAP_S = 120;
const MAX_PLAUSIBLE_KMH = 250;
const MOVING_SPEED_KMH = 3;
const MIN_STRETCH_S = 10;
/** The heading of a report only means something while the vehicle is moving. */
const HEADING_MIN_SPEED_KMH = 5;
/** Below this distance a rate per 100 km says nothing. */
const MIN_DISTANCE_KM = 20;
const HOUR_MS = 3_600_000;
/**
 * A tracker that reports every 30 s cannot show a harsh braking (a stop from 90 km/h takes 6 s: between two reports it looks like a gentle
 * slowing). The nearest thing it can show is a big drop of speed between two reports that are 20-40 s apart: counted as an estimate, apart
 * from the score. Arriving at a stop is the usual end of a drop (a red light, a car park) and so is a toll, so neither counts.
 */
const DROP_MIN_KMH = 50;
const DROP_MIN_GAP_S = 20;
const DROP_MAX_GAP_S = 40;
const DROP_MIN_END_SPEED_KMH = 5;
const DROP_TOLL_MARGIN_S = 60;

export interface RoadPoint {
  ts: Date;
  lat: number;
  lng: number;
  speed: number;
}

export interface HourStats {
  hour: Date;
  movingS: number;
  knownS: number;
  overS: number;
  km: number;
  knownKm: number;
  overKm: number;
  tollStations: number;
  hardDrops: number;
}

export interface Stretch {
  startedAt: Date;
  lat: number;
  lng: number;
  peakSpeed: number;
  limitKmh: number;
  durationS: number;
}

export const floorHour = (at: Date): Date => new Date(Math.floor(at.getTime() / HOUR_MS) * HOUR_MS);

function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * rad) / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(((bLng - aLng) * rad) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

/**
 * Pure: the hours and the stretches over the limit of one route (the reports of one device, oldest first), given the limit under each
 * report (null where the map has none) and the moments it went through toll stations. Time and distance of a step between two
 * reports belong to the hour of the later one and are judged by the later one's speed and limit.
 */
export function analyzeRoute(
  points: readonly RoadPoint[],
  limits: ReadonlyArray<number | null>,
  tollTimes: readonly Date[] = [],
): { hours: Map<number, HourStats>; stretches: Stretch[] } {
  const hours = new Map<number, HourStats>();
  const stretches: Stretch[] = [];
  const bucket = (at: Date): HourStats => {
    const key = floorHour(at).getTime();
    let stats = hours.get(key);
    if (!stats) {
      stats = { hour: new Date(key), movingS: 0, knownS: 0, overS: 0, km: 0, knownKm: 0, overKm: 0, tollStations: 0, hardDrops: 0 };
      hours.set(key, stats);
    }
    return stats;
  };

  // The stretch over the limit being followed: its first report, its fastest one, and the last report that was over.
  let run: { first: RoadPoint; peak: RoadPoint; peakLimit: number; last: RoadPoint } | null = null;
  const closeRun = () => {
    if (!run) return;
    const durationS = (run.last.ts.getTime() - run.first.ts.getTime()) / 1000;
    if (durationS >= MIN_STRETCH_S) {
      stretches.push({
        startedAt: run.first.ts,
        lat: run.peak.lat,
        lng: run.peak.lng,
        peakSpeed: Math.round(run.peak.speed),
        limitKmh: run.peakLimit,
        durationS: Math.round(durationS),
      });
    }
    run = null;
  };

  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const dt = (b.ts.getTime() - a.ts.getTime()) / 1000;
    const km = distanceKm(a.lat, a.lng, b.lat, b.lng);
    const trusted = dt > 0 && dt <= MAX_TRACKED_GAP_S && km / (dt / 3600) < MAX_PLAUSIBLE_KMH;
    if (!trusted) {
      closeRun();
      continue;
    }
    const stats = bucket(b.ts);
    stats.km += km;
    if (
      dt >= DROP_MIN_GAP_S &&
      dt <= DROP_MAX_GAP_S &&
      a.speed - b.speed >= DROP_MIN_KMH &&
      b.speed > DROP_MIN_END_SPEED_KMH &&
      !tollTimes.some((at) => at.getTime() >= a.ts.getTime() - DROP_TOLL_MARGIN_S * 1000 && at.getTime() <= b.ts.getTime() + DROP_TOLL_MARGIN_S * 1000)
    ) {
      stats.hardDrops += 1;
    }
    const limit = limits[i] ?? null;
    if (b.speed > MOVING_SPEED_KMH) {
      stats.movingS += dt;
      if (limit !== null) {
        stats.knownS += dt;
        stats.knownKm += km;
        if (b.speed > limit) {
          stats.overS += dt;
          stats.overKm += km;
        }
      }
    }

    if (limit !== null && b.speed > limit) {
      if (!run) {
        run = { first: b, peak: b, peakLimit: limit, last: b };
      } else {
        run.last = b;
        if (b.speed > run.peak.speed) {
          run.peak = b;
          run.peakLimit = limit;
        }
      }
    } else {
      closeRun();
    }
  }
  closeRun();

  for (const at of tollTimes) bucket(at).tollStations += 1;
  return { hours, stretches };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface RecomputeResult {
  vehicles: number;
  points: number;
  hours: number;
  stretches: number;
}

/**
 * Reads the positions of every vehicle (or of `vehicleIds`) from the start of the hour of `from` up to `to`, and replaces what was stored
 * for that period. A vehicle whose positions for the period are gone (pruned) keeps what it had: only a period that is actually read is
 * rewritten. Keep periods short (a few days): a vehicle's positions for the whole period are read at once. `pauseMs` waits between
 * vehicles, for the long first fill.
 */
export async function recomputeRoadStats(fromRaw: Date, to: Date, options: { vehicleIds?: string[]; pauseMs?: number } = {}): Promise<RecomputeResult> {
  const from = floorHour(fromRaw);
  const result: RecomputeResult = { vehicles: 0, points: 0, hours: 0, stretches: 0 };
  const fleet = await db
    .select({ id: vehicles.id, deviceId: vehicles.deviceId })
    .from(vehicles)
    .where(options.vehicleIds ? inArray(vehicles.id, options.vehicleIds) : undefined);
  const assignments = await getAssignmentWindows(fleet.map((v) => v.id));

  for (const vehicle of fleet) {
    const windows = assignments.get(vehicle.id) ?? (vehicle.deviceId ? [{ deviceId: vehicle.deviceId, from: new Date(0), to: null }] : []);
    const hours = new Map<number, HourStats>();
    const stretches: Stretch[] = [];
    let read = 0;

    for (const window of clipWindows(windows, from, to)) {
      const rows = await db
        .select({ ts: positions.ts, lat: positions.lat, lng: positions.lng, speed: positions.speed, angle: positions.angle })
        .from(positions)
        .where(and(eq(positions.deviceId, window.deviceId), gte(positions.ts, window.from), lt(positions.ts, window.to ?? to), sql`(${positions.lat} <> 0 or ${positions.lng} <> 0)`))
        .orderBy(asc(positions.ts));
      if (rows.length < 2) continue;
      read += rows.length;
      const limits = await roadLimitsForPointsAsync(rows.map((p) => [p.lat, p.lng, p.speed >= HEADING_MIN_SPEED_KMH ? p.angle : null] as const));
      const hits = await tollHitsOfRoute(rows.map((p) => ({ lat: p.lat, lng: p.lng, ts: p.ts, speed: p.speed })));
      const analysed = analyzeRoute(rows, limits, hits.map((hit) => hit.ts));
      for (const [key, stats] of analysed.hours) {
        const mine = hours.get(key);
        if (!mine) hours.set(key, stats);
        else {
          mine.movingS += stats.movingS;
          mine.knownS += stats.knownS;
          mine.overS += stats.overS;
          mine.km += stats.km;
          mine.knownKm += stats.knownKm;
          mine.overKm += stats.overKm;
          mine.tollStations += stats.tollStations;
          mine.hardDrops += stats.hardDrops;
        }
      }
      stretches.push(...analysed.stretches);
    }

    if (read > 0) {
      await db.transaction(async (tx) => {
        await tx.delete(vehicleRoadHourly).where(and(eq(vehicleRoadHourly.vehicleId, vehicle.id), gte(vehicleRoadHourly.hour, from), lt(vehicleRoadHourly.hour, to)));
        await tx.delete(vehicleSpeedingStretches).where(and(eq(vehicleSpeedingStretches.vehicleId, vehicle.id), gte(vehicleSpeedingStretches.startedAt, from), lt(vehicleSpeedingStretches.startedAt, to)));
        const hourRows = [...hours.values()].map((h) => ({ vehicleId: vehicle.id, ...h }));
        for (let i = 0; i < hourRows.length; i += 500) await tx.insert(vehicleRoadHourly).values(hourRows.slice(i, i + 500));
        const stretchRows = stretches.map((s) => ({ vehicleId: vehicle.id, ...s }));
        for (let i = 0; i < stretchRows.length; i += 500) await tx.insert(vehicleSpeedingStretches).values(stretchRows.slice(i, i + 500)).onConflictDoNothing();
      });
      result.vehicles += 1;
      result.points += read;
      result.hours += hours.size;
      result.stretches += stretches.length;
    }
    if (options.pauseMs) await sleep(options.pauseMs);
  }
  return result;
}

/**
 * The days (UTC) of the last `days` days that have nothing stored, or that still hold hours stored before the hard drops were counted,
 * newest first: what a first fill or a catch-up still has to read.
 */
export async function daysWithoutRoadStats(days: number, now = new Date()): Promise<Date[]> {
  const today = new Date(Math.floor(now.getTime() / (24 * HOUR_MS)) * 24 * HOUR_MS);
  const oldest = new Date(today.getTime() - days * 24 * HOUR_MS);
  const { rows } = await db.execute<{ day: Date; pending: boolean }>(sql`
    select date_trunc('day', hour at time zone 'UTC') as day, bool_or(hard_drops is null) as pending
    from vehicle_road_hourly where hour >= ${oldest.toISOString()} group by 1
  `);
  const have = new Set(rows.filter((r) => !r.pending).map((r) => new Date(`${new Date(r.day).toISOString().slice(0, 10)}T00:00:00Z`).getTime()));
  const missing: Date[] = [];
  for (let day = today.getTime(); day >= oldest.getTime(); day -= 24 * HOUR_MS) if (!have.has(day)) missing.push(new Date(day));
  return missing;
}

/** The oldest hour stored, or null before anything was: the windows from then on can be read from the stored totals. */
export async function roadStatsSince(): Promise<Date | null> {
  const { rows } = await db.execute<{ since: Date | null }>(sql`select min(hour) as since from vehicle_road_hourly`);
  const since = rows[0]?.since;
  return since ? new Date(since) : null;
}

export interface RoadTotals {
  movingS: number;
  knownS: number;
  overS: number;
  km: number;
  knownKm: number;
  overKm: number;
  tollStations: number;
  /** Null while some hour of the window was stored before they were counted. */
  hardDrops: number | null;
  stretches: number;
  maxOverKmh: number;
}

/** The stored totals of each vehicle over a window (whole hours: the hour that holds `from` counts, the one that holds `to` too). */
export async function getRoadTotals(vehicleIds: readonly string[], from: Date, to: Date): Promise<Map<string, RoadTotals>> {
  const out = new Map<string, RoadTotals>();
  if (vehicleIds.length === 0) return out;
  const ids = [...vehicleIds];
  const hourly = await db
    .select({
      vehicleId: vehicleRoadHourly.vehicleId,
      movingS: sql<number>`sum(${vehicleRoadHourly.movingS})::float`,
      knownS: sql<number>`sum(${vehicleRoadHourly.knownS})::float`,
      overS: sql<number>`sum(${vehicleRoadHourly.overS})::float`,
      km: sql<number>`sum(${vehicleRoadHourly.km})::float`,
      knownKm: sql<number>`sum(${vehicleRoadHourly.knownKm})::float`,
      overKm: sql<number>`sum(${vehicleRoadHourly.overKm})::float`,
      tollStations: sql<number>`sum(${vehicleRoadHourly.tollStations})::int`,
      hardDrops: sql<number | null>`case when count(*) filter (where ${vehicleRoadHourly.hardDrops} is null) > 0 then null else sum(${vehicleRoadHourly.hardDrops})::int end`,
    })
    .from(vehicleRoadHourly)
    .where(and(inArray(vehicleRoadHourly.vehicleId, ids), gte(vehicleRoadHourly.hour, floorHour(from)), lt(vehicleRoadHourly.hour, to)))
    .groupBy(vehicleRoadHourly.vehicleId);
  for (const row of hourly) out.set(row.vehicleId, { ...row, stretches: 0, maxOverKmh: 0 });

  const over = await db
    .select({
      vehicleId: vehicleSpeedingStretches.vehicleId,
      stretches: sql<number>`count(*)::int`,
      maxOver: sql<number>`max(${vehicleSpeedingStretches.peakSpeed} - ${vehicleSpeedingStretches.limitKmh})::int`,
    })
    .from(vehicleSpeedingStretches)
    .where(and(inArray(vehicleSpeedingStretches.vehicleId, ids), gte(vehicleSpeedingStretches.startedAt, from), lt(vehicleSpeedingStretches.startedAt, to)))
    .groupBy(vehicleSpeedingStretches.vehicleId);
  for (const row of over) {
    const totals = out.get(row.vehicleId);
    if (totals) {
      totals.stretches = row.stretches;
      totals.maxOverKmh = row.maxOver;
    }
  }
  return out;
}

/** What "Stile di guida" shows of a vehicle's driving against the limits of the roads. */
export interface RoadSummary {
  /** Hours spent moving in the period. */
  movingHours: number;
  /** Share of the moving time on a road whose limit is in the map: how much to trust the rest. */
  knownPct: number | null;
  /** Of the time on roads with a known limit, the share spent over it. */
  timeOverPct: number | null;
  /** Of the distance on roads with a known limit, the share driven over it. */
  distanceOverPct: number | null;
  /** Stretches over the limit that lasted. */
  overStretches: number;
  /** The most over a limit it went, km/h. */
  maxOverKmh: number;
  /** Null when the client has not got Peajes. */
  tolls: { stations: number; tolls: number; per100Km: number | null } | null;
  /** Big drops of speed between two reports (for a tracker that reports every 30 s, the nearest thing to harsh braking): an estimate, not part of the score. Null while still being worked out. */
  slowdowns: { count: number; per100Km: number | null } | null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (part: number, whole: number): number | null => (whole > 0 ? round1((100 * part) / whole) : null);

/** Pure: the stored totals of a vehicle -> what the API returns (null when it did not drive in the period). */
export function summarizeRoad(totals: RoadTotals | undefined, includeTolls: boolean): RoadSummary | null {
  if (!totals || totals.movingS <= 0) return null;
  const tolls = Math.round(totals.tollStations / 2);
  return {
    movingHours: round1(totals.movingS / 3600),
    knownPct: pct(totals.knownS, totals.movingS),
    timeOverPct: pct(totals.overS, totals.knownS),
    distanceOverPct: pct(totals.overKm, totals.knownKm),
    overStretches: totals.stretches,
    maxOverKmh: totals.maxOverKmh,
    tolls: includeTolls ? { stations: totals.tollStations, tolls, per100Km: totals.km >= MIN_DISTANCE_KM ? round1((totals.tollStations / 2 / totals.km) * 100) : null } : null,
    slowdowns:
      totals.hardDrops === null ? null : { count: totals.hardDrops, per100Km: totals.km >= MIN_DISTANCE_KM ? round1((totals.hardDrops / totals.km) * 100) : null },
  };
}

/**
 * The same stretches worked out now from the positions, for a short window the job may not have read yet (it runs every half hour): a trip
 * that has just ended.
 */
export async function computeStretches(windows: readonly DeviceWindow[], from: Date, to: Date): Promise<Stretch[]> {
  const out: Stretch[] = [];
  for (const window of clipWindows(windows, from, to)) {
    const rows = await db
      .select({ ts: positions.ts, lat: positions.lat, lng: positions.lng, speed: positions.speed, angle: positions.angle })
      .from(positions)
      .where(and(eq(positions.deviceId, window.deviceId), gte(positions.ts, window.from), lte(positions.ts, window.to ?? to), sql`(${positions.lat} <> 0 or ${positions.lng} <> 0)`))
      .orderBy(asc(positions.ts));
    if (rows.length < 2) continue;
    const limits = await roadLimitsForPointsAsync(rows.map((p) => [p.lat, p.lng, p.speed >= HEADING_MIN_SPEED_KMH ? p.angle : null] as const));
    out.push(...analyzeRoute(rows, limits).stretches);
  }
  return out;
}

/** A vehicle's time on known roads and over their limit, hour by hour, in a window. */
export async function getRoadHours(vehicleId: string, from: Date, to: Date): Promise<Array<{ hour: Date; overS: number; knownS: number }>> {
  return db
    .select({ hour: vehicleRoadHourly.hour, overS: vehicleRoadHourly.overS, knownS: vehicleRoadHourly.knownS })
    .from(vehicleRoadHourly)
    .where(and(eq(vehicleRoadHourly.vehicleId, vehicleId), gte(vehicleRoadHourly.hour, floorHour(from)), lt(vehicleRoadHourly.hour, to)));
}

/** The stretches over the limit of the road of one vehicle in a window, oldest first. */
export async function getSpeedingStretches(vehicleId: string, from: Date, to: Date): Promise<Stretch[]> {
  return db
    .select({
      startedAt: vehicleSpeedingStretches.startedAt,
      lat: vehicleSpeedingStretches.lat,
      lng: vehicleSpeedingStretches.lng,
      peakSpeed: vehicleSpeedingStretches.peakSpeed,
      limitKmh: vehicleSpeedingStretches.limitKmh,
      durationS: vehicleSpeedingStretches.durationS,
    })
    .from(vehicleSpeedingStretches)
    .where(and(eq(vehicleSpeedingStretches.vehicleId, vehicleId), gte(vehicleSpeedingStretches.startedAt, from), lt(vehicleSpeedingStretches.startedAt, to)))
    .orderBy(asc(vehicleSpeedingStretches.startedAt));
}
