import { and, asc, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { positions } from "../db/schema/index.js";
import { parseBeaconPayload } from "./beaconParser.js";
import type { Scan } from "./driverIdentification.js";
import { isInsidePolygonPath, type LatLng } from "./geofenceGeometry.js";
import { windowsCondition, type DeviceWindow } from "./position.service.js";

/**
 * What the activity reports read from a vehicle's positions: the stretches with the engine running and the vehicle standing, the times it
 * was by a given point, its way through the client's places, and the beacons it heard. Each query takes the device windows of one vehicle.
 */

/** Two reports further apart than this do not belong to the same stretch of standing with the engine on: the tracker was silent between. */
const IDLE_MAX_GAP_MINUTES = 15;

export interface IdleStretch {
  startedAt: Date;
  endedAt: Date;
  seconds: number;
  lat: number;
  lng: number;
}

/** Stretches of at least `minSeconds` with the ignition on and no speed, oldest first. */
export async function getIdleStretches(windows: readonly DeviceWindow[], from: Date, to: Date, minSeconds: number): Promise<IdleStretch[]> {
  const span = windowsCondition(windows, positions, from, to);
  if (!span) return [];
  const gap = sql.raw(`interval '${IDLE_MAX_GAP_MINUTES} minutes'`);
  const { rows } = await db.execute<{ started: Date | string; ended: Date | string; lat: number; lng: number }>(sql`
    with s as (
      select ts, lat, lng, (speed = 0 and (io_data->>'239') = '1') as idle
      from positions
      where ${span} and io_data ? '239'
    ), n as (
      select *, lead(ts) over (order by ts) as n_ts, lag(ts) over (order by ts) as p_ts, lag(idle) over (order by ts) as p_idle from s
    ), g as (
      select *, sum(case when idle and (p_idle is distinct from true or ts - p_ts > ${gap}) then 1 else 0 end) over (order by ts) as stretch
      from n
    )
    select min(ts) as started,
           max(case when n_ts - ts <= ${gap} then n_ts else ts end) as ended,
           (array_agg(lat order by ts))[1] as lat, (array_agg(lng order by ts))[1] as lng
    from g
    where idle
    group by stretch
    order by min(ts)
  `);
  return rows
    .map((row) => {
      const startedAt = new Date(row.started);
      const endedAt = new Date(row.ended);
      return { startedAt, endedAt, seconds: Math.round((endedAt.getTime() - startedAt.getTime()) / 1000), lat: row.lat, lng: row.lng };
    })
    .filter((stretch) => stretch.seconds >= minSeconds);
}

export interface PlacePass {
  /** First and last report by the point. */
  startedAt: Date;
  endedAt: Date;
  /** The nearest it came, in metres. */
  closestMeters: number;
}

const M_PER_DEG = 111_320;

/**
 * The times the vehicle was within `radiusMeters` of a point. Besides the reports themselves, the straight line between two reports close in
 * time is looked at, so a vehicle that drove past between one report and the next is not missed.
 */
export async function getPlacePasses(windows: readonly DeviceWindow[], from: Date, to: Date, point: LatLng, radiusMeters: number): Promise<PlacePass[]> {
  const span = windowsCondition(windows, positions, from, to);
  if (!span) return [];
  const xScale = Math.cos((point.lat * Math.PI) / 180) * M_PER_DEG;
  const { rows } = await db.execute<{ started: Date | string; ended: Date | string; closest: number }>(sql`
    with p as (
      select ts, (lng - ${point.lng}::float) * ${xScale}::float as x, (lat - ${point.lat}::float) * ${M_PER_DEG}::float as y
      from positions
      where ${span} and (lat <> 0 or lng <> 0)
    ), s as (
      select ts, x, y, lag(ts) over (order by ts) as p_ts, lag(x) over (order by ts) as px, lag(y) over (order by ts) as py from p
    ), l as (
      select *,
             case when p_ts is not null and ts - p_ts <= interval '3 minutes' and power(x - px, 2) + power(y - py, 2) between 1 and 1000000
                  then power(x - px, 2) + power(y - py, 2) end as len2
      from s
    ), d as (
      select ts,
             case when len2 is null then sqrt(x * x + y * y)
                  else sqrt(
                    power(px + greatest(0, least(1, -(px * (x - px) + py * (y - py)) / len2)) * (x - px), 2)
                    + power(py + greatest(0, least(1, -(px * (x - px) + py * (y - py)) / len2)) * (y - py), 2))
             end as dist
      from l
    ), h as (
      select ts, dist, dist <= ${radiusMeters}::float as hit, lag(dist <= ${radiusMeters}::float) over (order by ts) as p_hit from d
    ), g as (
      select *, sum(case when hit and p_hit is distinct from true then 1 else 0 end) over (order by ts) as visit from h
    )
    select min(ts) as started, max(ts) as ended, min(dist)::float as closest
    from g
    where hit
    group by visit
    order by min(ts)
  `);
  return rows.map((row) => ({ startedAt: new Date(row.started), endedAt: new Date(row.ended), closestMeters: Math.round(row.closest) }));
}

export interface TracePoint {
  ts: Date;
  lat: number;
  lng: number;
}

/**
 * The way of a vehicle, thinned to what is needed to see it come into and leave a place: the reports in movement (one every 20 s at most),
 * the first one after it stops, and the first of the period. A vehicle that stands still cannot cross a boundary.
 */
export async function getMovementTrace(windows: readonly DeviceWindow[], from: Date, to: Date): Promise<TracePoint[]> {
  const span = windowsCondition(windows, positions, from, to);
  if (!span) return [];
  const { rows } = await db.execute<{ ts: Date | string; lat: number; lng: number }>(sql`
    with m as (
      select ts, lat, lng, speed, lag(speed) over (order by ts) as p_speed
      from positions
      where ${span} and (lat <> 0 or lng <> 0)
    ), f as (
      select ts, lat, lng, floor(extract(epoch from ts) / 20) as bucket, speed > 0 as moving
      from m
      where speed > 0 or p_speed > 0 or p_speed is null
    )
    select distinct on (bucket, moving) ts, lat, lng from f order by bucket, moving, ts
  `);
  return rows.map((row) => ({ ts: new Date(row.ts), lat: row.lat, lng: row.lng })).sort((a, b) => a.ts.getTime() - b.ts.getTime());
}

export interface Zone {
  name: string;
  type: "circle" | "polygon";
  lat: number | null;
  lng: number | null;
  radiusMeters: number | null;
  path: LatLng[][] | null;
}

export interface ZoneVisit {
  zone: string;
  /** Null: it was already inside when the period began. */
  enteredAt: Date | null;
  /** Null: still inside when the period ended. */
  leftAt: Date | null;
}

function metersBetween(a: LatLng, b: LatLng): number {
  const rad = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** Whether a point is in the zone, given where it was: a circle is only left a little beyond its edge, so GPS noise there is not a coming and going. */
function insideTest(zone: Zone): ((point: LatLng, wasInside: boolean) => boolean) | null {
  if (zone.type === "circle") {
    const { lat, lng, radiusMeters } = zone;
    if (lat == null || lng == null || radiusMeters == null) return null;
    return (point, wasInside) => metersBetween(point, { lat, lng }) <= (wasInside ? radiusMeters * 1.15 + 20 : radiusMeters);
  }
  const path = zone.path;
  if (!path?.length) return null;
  const lats = path.flatMap((ring) => ring.map((p) => p.lat));
  const lngs = path.flatMap((ring) => ring.map((p) => p.lng));
  const box = { south: Math.min(...lats), north: Math.max(...lats), west: Math.min(...lngs), east: Math.max(...lngs) };
  return (point) => point.lat >= box.south && point.lat <= box.north && point.lng >= box.west && point.lng <= box.east && isInsidePolygonPath(point, path);
}

/** Each stay of the vehicle in each zone. A stay with neither a way in nor a way out (never moved from there) is left out. */
export function zoneVisits(trace: readonly TracePoint[], zones: readonly Zone[]): ZoneVisit[] {
  const visits: ZoneVisit[] = [];
  for (const zone of zones) {
    const inside = insideTest(zone);
    if (!inside || trace.length === 0) continue;
    let within = inside(trace[0]!, false);
    let enteredAt: Date | null = null;
    for (let i = 1; i < trace.length; i++) {
      const point = trace[i]!;
      const now = inside(point, within);
      if (now === within) continue;
      within = now;
      if (now) enteredAt = point.ts;
      else {
        visits.push({ zone: zone.name, enteredAt, leftAt: point.ts });
        enteredAt = null;
      }
    }
    if (within && enteredAt) visits.push({ zone: zone.name, enteredAt, leftAt: null });
  }
  return visits;
}

/** The beacon scans of a vehicle in the period, oldest first (the parts of one scan merged). */
export async function getBeaconScans(vehicleId: string, windows: readonly DeviceWindow[], from: Date, to: Date): Promise<Scan[]> {
  const span = windowsCondition(windows, positions, from, to);
  if (!span) return [];
  const rows = await db
    .select({ ts: positions.ts, speed: positions.speed, hex: sql<string>`${positions.ioData}->>'385'` })
    .from(positions)
    .where(and(span, sql`${positions.ioData} ? '385'`))
    .orderBy(asc(positions.ts));
  const scans = new Map<number, Scan>();
  for (const row of rows) {
    const ts = row.ts.getTime();
    const scan = scans.get(ts) ?? { vehicleId, ts, speedKmh: row.speed, beacons: [] };
    scan.speedKmh = Math.max(scan.speedKmh, row.speed);
    scan.beacons.push(...parseBeaconPayload(row.hex));
    scans.set(ts, scan);
  }
  return [...scans.values()];
}
