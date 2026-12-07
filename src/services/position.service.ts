import { and, asc, desc, eq, gte, inArray, lt, lte, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { db } from "../db/client.js";
import { deviceEvents, positions, type DeviceEvent, type Position } from "../db/schema/index.js";
import { AVL_ID } from "../tcp-server/codec8/avlIds.js";
import { serializeIoElements } from "../tcp-server/codec8/ioSerialize.js";
import type { AvlRecord } from "../tcp-server/codec8/types.js";
import { DEVICE_ALARM_KEYS, DEVICE_ALARMS, findTrackingGaps, TRACKING_GAP_EVENT } from "./deviceAlarms.js";

const EVENT_AVL_IDS: ReadonlySet<number> = new Set([
  AVL_ID.IGNITION,
  AVL_ID.MOVEMENT,
  ...DEVICE_ALARM_KEYS.map((key) => DEVICE_ALARMS[key].avlId),
]);

/**
 * Persists every AVL record from a decoded packet as a position row, plus a
 * `device_events` row for any record whose Event IO ID is one we track explicitly
 * (e.g. ignition on/off). Runs as a single transaction so a packet is stored atomically.
 */
export async function storeAvlRecords(deviceId: string, records: AvlRecord[]): Promise<void> {
  if (records.length === 0) return;

  await db.transaction(async (tx) => {
    // The newest record stored before this packet: what the first of these is measured against to see a silent stretch.
    const earliest = new Date(Math.min(...records.map((record) => record.timestamp.getTime())));
    const [previous] = await tx
      .select({ ts: positions.ts })
      .from(positions)
      .where(and(eq(positions.deviceId, deviceId), lt(positions.ts, earliest)))
      .orderBy(desc(positions.ts))
      .limit(1);
    const gaps = findTrackingGaps(previous?.ts ?? null, records.map((record) => record.timestamp));

    await tx.insert(positions).values(
      records.map((record) => ({
        deviceId,
        ts: record.timestamp,
        lat: record.gps.latitude,
        lng: record.gps.longitude,
        altitude: record.gps.altitude,
        angle: record.gps.angle,
        satellites: record.gps.satellites,
        speed: record.gps.speed,
        priority: record.priority,
        ioData: serializeIoElements(record.io),
      })),
    );

    const eventRows = records
      .filter((record) => EVENT_AVL_IDS.has(record.io.eventId))
      .map((record) => ({
        deviceId,
        ts: record.timestamp,
        type: eventTypeFromAvlId(record.io.eventId),
        payload: serializeIoElements(record.io),
      }));

    const gapRows = gaps.map((gap) => ({
      deviceId,
      ts: gap.to,
      type: TRACKING_GAP_EVENT,
      payload: { from: gap.from.toISOString(), to: gap.to.toISOString(), minutes: Math.round((gap.to.getTime() - gap.from.getTime()) / 60_000) },
    }));

    if (eventRows.length + gapRows.length > 0) {
      await tx.insert(deviceEvents).values([...eventRows, ...gapRows]);
    }
  });
}

export function eventTypeFromAvlId(avlId: number): string {
  switch (avlId) {
    case AVL_ID.IGNITION:
      return "ignition_change";
    case AVL_ID.MOVEMENT:
      return "movement_change";
    default: {
      const alarm = DEVICE_ALARM_KEYS.map((key) => DEVICE_ALARMS[key]).find((a) => a.avlId === avlId);
      return alarm ? alarm.eventType : `avl_${avlId}`;
    }
  }
}

/**
 * A report with a GPS fix. A tracker that has no fix (indoors, just powered on) still reports,
 * with latitude and longitude 0/0 — a point in the Gulf of Guinea that must never be shown,
 * drawn or measured. Those reports are still stored: they carry voltage, signal and alarms.
 */
export function hasFix(position: { lat: number; lng: number }): boolean {
  return position.lat !== 0 || position.lng !== 0;
}

const WITH_FIX = sql`(${positions.lat} <> 0 or ${positions.lng} <> 0)`;

/** How far back the last known location is looked up when the newest report has no fix. Kept to
 * the uncompressed part of the table so a device that never gets a fix cannot make every poll
 * scan its whole history. */
const LAST_FIX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/** The newest report as it is, fix or not — for what it carries besides the location (IO data). */
export async function getLatestReading(deviceId: string): Promise<Position | undefined> {
  const [row] = await db
    .select()
    .from(positions)
    .where(eq(positions.deviceId, deviceId))
    .orderBy(desc(positions.ts))
    .limit(1);
  return row;
}

/** How far back to look for the last report that carried the car's own odometer. */
const ODOMETER_LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * The newest report that carries the car's own odometer (OBD, ID 389). The newest report overall is often a beacon scan
 * or another partial record that does not, and a parked car sends few of them: the last km it showed are still its km.
 */
export async function getLatestOdometerReading(deviceId: string, now: Date = new Date()): Promise<Position | undefined> {
  const [row] = await db
    .select()
    .from(positions)
    .where(
      and(
        eq(positions.deviceId, deviceId),
        gte(positions.ts, new Date(now.getTime() - ODOMETER_LOOKBACK_MS)),
        sql`${positions.ioData}->>'389' is not null`,
      ),
    )
    .orderBy(desc(positions.ts))
    .limit(1);
  return row;
}

/**
 * The latest position of a device: the newest report, with the last known location filled in
 * when that report has no fix (what trackers do themselves). Undefined when the device has no
 * location to show at all — it has never had a fix, or not within the last 7 days.
 */
export async function getLatestPosition(deviceId: string): Promise<Position | undefined> {
  const newest = await getLatestReading(deviceId);
  if (!newest || hasFix(newest)) return newest;

  const [lastFix] = await db
    .select()
    .from(positions)
    .where(
      and(
        eq(positions.deviceId, deviceId),
        WITH_FIX,
        gte(positions.ts, new Date(newest.ts.getTime() - LAST_FIX_LOOKBACK_MS)),
      ),
    )
    .orderBy(desc(positions.ts))
    .limit(1);
  if (!lastFix) return undefined;
  return { ...newest, lat: lastFix.lat, lng: lastFix.lng, altitude: lastFix.altitude, angle: lastFix.angle };
}

/**
 * The last known position of many devices in ONE query (what the live map starts from), instead of one request per vehicle.
 * Same answer as getLatestPosition for each: the newest report, and when that one has no fix the last report that had one
 * (within the same look-back). A device with nothing to show is simply absent from the result.
 */
export async function getLatestPositionsForDevices(deviceIds: string[]): Promise<Map<string, Position>> {
  const result = new Map<string, Position>();
  const unique = [...new Set(deviceIds)];
  if (unique.length === 0) return result;
  const list = sql.join(
    unique.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const lookbackDays = LAST_FIX_LOOKBACK_MS / 86_400_000;
  // One index lookup per device inside a single statement: the newest report, plus (only if that one has no fix) the last one with a fix.
  const rows = await db.execute<{
    id: string;
    device_id: string;
    ts: Date | string;
    lat: number;
    lng: number;
    altitude: number;
    angle: number;
    satellites: number | null;
    speed: number;
    priority: number;
    io_data: Record<string, unknown>;
    fix_lat: number | null;
    fix_lng: number | null;
    fix_altitude: number | null;
    fix_angle: number | null;
  }>(sql`
    select n.id, n.device_id, n.ts, n.lat, n.lng, n.altitude, n.angle, n.satellites, n.speed, n.priority, n.io_data,
           f.lat as fix_lat, f.lng as fix_lng, f.altitude as fix_altitude, f.angle as fix_angle
    from unnest(array[${list}]) as d(id)
    cross join lateral (select * from positions p where p.device_id = d.id order by p.ts desc limit 1) n
    left join lateral (
      select q.lat, q.lng, q.altitude, q.angle from positions q
      where n.lat = 0 and n.lng = 0 and q.device_id = d.id and (q.lat <> 0 or q.lng <> 0)
        and q.ts >= n.ts - make_interval(days => ${lookbackDays})
      order by q.ts desc limit 1
    ) f on true
  `);
  for (const row of rows.rows) {
    const newest: Position = {
      id: row.id,
      deviceId: row.device_id,
      ts: new Date(row.ts),
      lat: row.lat,
      lng: row.lng,
      altitude: row.altitude,
      angle: row.angle,
      satellites: row.satellites,
      speed: row.speed,
      priority: row.priority,
      ioData: row.io_data,
    };
    if (hasFix(newest)) {
      result.set(row.device_id, newest);
    } else if (row.fix_lat !== null && row.fix_lng !== null) {
      result.set(row.device_id, { ...newest, lat: row.fix_lat, lng: row.fix_lng, altitude: row.fix_altitude ?? 0, angle: row.fix_angle ?? 0 });
    }
  }
  return result;
}

/** A stretch of time during which a device was on a vehicle: what that device recorded in it belongs to the vehicle. `to` null: still on it. */
export interface DeviceWindow {
  deviceId: string;
  from: Date;
  to: Date | null;
}

const EPOCH = new Date(0);

/** The rows of these windows within `from`..`to`: for each window, that device's rows in the part of the window that falls in the range. */
export function windowsCondition(
  windows: readonly DeviceWindow[],
  columns: { deviceId: AnyColumn; ts: AnyColumn },
  from?: Date,
  to?: Date,
): SQL | undefined {
  const parts: SQL[] = [];
  for (const window of windows) {
    const start = from && from > window.from ? from : window.from;
    const end = to && (!window.to || to < window.to) ? to : window.to;
    if (end && end < start) continue;
    const conditions = [eq(columns.deviceId, window.deviceId), gte(columns.ts, start)];
    if (end) conditions.push(lte(columns.ts, end));
    parts.push(and(...conditions)!);
  }
  return parts.length === 0 ? undefined : or(...parts);
}

export interface PositionHistoryQuery {
  /** One device, all of its history; or `windows`, the devices a vehicle carried and when (what a vehicle's history is made of). */
  deviceId?: string;
  windows?: readonly DeviceWindow[];
  from?: Date;
  to?: Date;
  limit?: number;
  /** Spreads at most this many points over the whole range (oldest to newest) instead of cutting it at the newest `limit`. */
  maxPoints?: number;
}

/**
 * The timestamps to keep so a long range fits `maxPoints`: the range is cut into runs of equal length and the fastest report of each
 * run stays (the first and last one always do), so the route keeps its shape and no speeding peak disappears with the thinning.
 */
export function thinningKeep(rows: Array<{ ts: Date; speed: number }>, maxPoints: number): Date[] {
  if (rows.length <= maxPoints) return rows.map((row) => row.ts);
  const run = Math.ceil(rows.length / maxPoints);
  const keep: Date[] = [];
  for (let start = 0; start < rows.length; start += run) {
    let best = rows[start]!;
    for (const row of rows.slice(start, start + run)) if (row.speed > best.speed) best = row;
    keep.push(best.ts);
  }
  // The route starts and ends where the vehicle did, not at the fastest point of its first and last run.
  keep[0] = rows[0]!.ts;
  keep[keep.length - 1] = rows[rows.length - 1]!.ts;
  return keep;
}

export async function getPositionHistory({
  deviceId,
  windows,
  from,
  to,
  limit = 500,
  maxPoints,
}: PositionHistoryQuery): Promise<Position[]> {
  const span = windowsCondition(windows ?? (deviceId ? [{ deviceId, from: EPOCH, to: null }] : []), positions, from, to);
  if (!span) return [];
  const conditions = [span, WITH_FIX];

  if (maxPoints) {
    const light = await db
      .select({ ts: positions.ts, speed: positions.speed })
      .from(positions)
      .where(and(...conditions))
      .orderBy(asc(positions.ts));
    const keep = thinningKeep(light, Math.min(maxPoints, 5000));
    if (keep.length === 0) return [];
    return db
      .select()
      .from(positions)
      .where(and(span, inArray(positions.ts, keep)))
      .orderBy(desc(positions.ts));
  }

  return db
    .select()
    .from(positions)
    .where(and(...conditions))
    .orderBy(desc(positions.ts))
    .limit(Math.min(limit, 5000));
}

export interface DeviceEventsQuery {
  deviceId?: string;
  /** The devices a vehicle carried and when (see PositionHistoryQuery). */
  windows?: readonly DeviceWindow[];
  from?: Date;
  to?: Date;
  limit?: number;
}

export async function getDeviceEvents({
  deviceId,
  windows,
  from,
  to,
  limit = 100,
}: DeviceEventsQuery): Promise<DeviceEvent[]> {
  const span = windowsCondition(windows ?? (deviceId ? [{ deviceId, from: EPOCH, to: null }] : []), deviceEvents, from, to);
  if (!span) return [];

  return db
    .select()
    .from(deviceEvents)
    .where(span)
    .orderBy(desc(deviceEvents.ts))
    .limit(Math.min(limit, 1000));
}

/** The newest event of each tracker-alarm type for a device (what decides whether the alarm
 * is currently raised). Keyed by event type; types that never happened are absent. */
export async function getLatestAlarmEvents(deviceId: string): Promise<Map<string, DeviceEvent>> {
  const types = [...DEVICE_ALARM_KEYS.map((key) => DEVICE_ALARMS[key].eventType), TRACKING_GAP_EVENT];
  const rows = await db
    .selectDistinctOn([deviceEvents.type])
    .from(deviceEvents)
    .where(and(eq(deviceEvents.deviceId, deviceId), inArray(deviceEvents.type, types)))
    .orderBy(deviceEvents.type, desc(deviceEvents.ts));
  return new Map(rows.map((row) => [row.type, row]));
}
