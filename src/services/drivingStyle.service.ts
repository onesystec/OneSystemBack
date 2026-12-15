import { inArray, isNotNull, and, sql, type SQL } from "drizzle-orm";
import { db } from "../db/client.js";
import { devices } from "../db/schema/index.js";
import { addDays, romeDay, startOfRomeDay } from "./dailyKm.service.js";
import type { DeviceWindow } from "./position.service.js";
import { clipWindows, getAssignmentWindows } from "./vehicleAssignment.service.js";
import { computeStretches, getRoadHours, getRoadTotals, getSpeedingStretches, roadStatsSince, summarizeRoad, type RoadSummary } from "./roadDriving.service.js";
import { listVehiclesForOrg } from "./vehicle.service.js";
import { fetchVelocityScores, type VelocityVehicleScores } from "./velocityScores.service.js";

/**
 * Driving-style scores — the single implementation behind both the public /v1 API and the
 * app's Conducción page. Everything is aggregated inside Postgres, so a request moves a few
 * numbers over the wire instead of every GPS sample.
 *
 * The rules are physical, not "did the speed change by X between two reports", so the result
 * doesn't depend on how often a device happens to report:
 *  - harsh braking / acceleration: deceleration / acceleration between consecutive reports
 *  - harsh cornering: lateral acceleration (speed x rate of heading change)
 *  - speeding: a stretch that stays over the limit for a few seconds (GPS speed has
 *    single-report blips that must not count)
 * and scores are per 100 km driven, so a vehicle that drives 3,000 km isn't punished
 * relative to one that drives 300.
 */

// Thresholds (m/s²; 1 g ≈ 9.8). Typical "harsh event" levels for road vehicles, chosen after
// calibrating against a real week of a delivery van (see git history of this file).
const HARSH_BRAKING_MS2 = 3.5;
const HARSH_ACCELERATION_MS2 = 3.0;
const HARSH_CORNERING_MS2 = 4.0;
/** Ignore tiny speed changes at very short report intervals (GPS speed resolution noise). */
const MIN_SPEED_CHANGE_KMH = 10;
/** Heading from GPS is unreliable when crawling. */
const MIN_CORNERING_SPEED_KMH = 25;
/** The physics only holds between reports this close; further apart they're averaged away. */
const MAX_DENSE_GAP_S = 10;
const MIN_SPEEDING_STRETCH_S = 10;
/**
 * Two reports less than a second apart cannot be told apart by their speeds and headings: the heading jumping between them read as a
 * violent turn (a tracker that sends bursts showed three times the corners it drove).
 */
const MIN_REPORT_GAP_S = 1;
/**
 * The rules of the app's own calculation, set on 2026-12-07 against Radius Velocity's accelerometer reports of the same fleet (its drivers:
 * 0.1-1.2 harsh brakings and 0.1-1.8 harsh corners an hour, hardly any acceleration): higher thresholds, and one event per manoeuvre
 * (hits less than 5 s apart are the same one). The public /v1 API keeps the original ones.
 */
const CALIBRATED = { braking: 4.5, acceleration: 4.0, cornering: 6.0, sameManoeuvreS: 5 };
/** The app's speeding score by the share of the time over the limit of the road: each percent costs this many points. */
export const SPEEDING_POINTS_PER_PCT = 2.5;
/** With less than this on roads with a known limit, a share says little: the count of stretches stands. */
const MIN_KNOWN_FOR_SHARE_S = 600;
const MOVING_SPEED_KMH = 3;
const MAX_TRACKED_GAP_S = 120;
const MAX_PLAUSIBLE_KMH = 250;
const TRIP_STOP_MINUTES = 3;

/** Points lost for each incident per 100 km driven. */
const POINTS_PER_INCIDENT_PER_100KM = 5;
/** Below this distance a rate per 100 km says nothing. */
const MIN_DISTANCE_KM = 20;
/** Share of the distance that must be covered by dense reports for the harsh-event rules to mean anything. */
const MIN_DENSE_SHARE = 0.5;

/**
 * Radius Velocity's own way of scoring, read off its Driver Performance report (18 vehicles, a week and a day): every category is
 * `100 − K × events per hour of driving`, floored at 0, and the overall score is the plain average of the four (25% each, the
 * account's "Rating Settings"). The acceleration constant fits all 26 cases checked exactly; braking and cornering to within 2 and 1
 * points. Velocity's speeding score depends on more than the event count, so its constant is an approximation (about 12–16 per event
 * per hour). Velocity counts what the device's accelerometer detects; here the events are the ones OneTrack finds in the GPS.
 */
export const VELOCITY_METHOD = {
  acceleration: { k: 27.7, round: Math.round },
  braking: { k: 54.5, round: Math.ceil },
  cornering: { k: 49.2, round: Math.round },
  speeding: { k: 14.5, round: Math.round },
  /** Below this many hours of driving a rate per hour says nothing. */
  minHours: 2,
} as const;

export const DEFAULT_SPEED_LIMIT_KMH = 120;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 500;

/** Velocity's formula for one category: 0–100, where 100 is no events. */
export function velocityScore(events: number, hours: number, category: "acceleration" | "braking" | "cornering" | "speeding"): number {
  const { k, round } = VELOCITY_METHOD[category];
  return Math.max(0, Math.min(100, round(100 - (k * events) / hours)));
}

export const DRIVING_RULES = {
  harshBrakingMs2: HARSH_BRAKING_MS2,
  harshAccelerationMs2: HARSH_ACCELERATION_MS2,
  harshCorneringMs2: HARSH_CORNERING_MS2,
  speedingMinSeconds: MIN_SPEEDING_STRETCH_S,
  pointsPerIncidentPer100Km: POINTS_PER_INCIDENT_PER_100KM,
  minDistanceKm: MIN_DISTANCE_KM,
  velocityMinHours: VELOCITY_METHOD.minHours,
} as const;

export interface IncidentCounts {
  harshBraking: number;
  harshAcceleration: number;
  harshCornering: number;
  speeding: number;
}

export type DrivingQuality = "full" | "speeding_only" | "insufficient_data" | "no_data";

export interface DrivingScores {
  overall: number;
  /** null when the device reports too sparsely to detect harsh events (quality "speeding_only"). */
  harshBraking: number | null;
  harshAcceleration: number | null;
  harshCornering: number | null;
  speeding: number;
  grade: "A+" | "A" | "B" | "C" | "D";
}

/** 1-100, where 100 is spotless — never 0, matching the app's rings. */
export function scoreFromRate(incidentsPer100Km: number): number {
  return Math.max(1, Math.min(100, Math.round(100 - incidentsPer100Km * POINTS_PER_INCIDENT_PER_100KM)));
}

export function scoreGrade(score: number): DrivingScores["grade"] {
  if (score >= 90) return "A+";
  if (score >= 75) return "A";
  if (score >= 60) return "B";
  if (score >= 40) return "C";
  return "D";
}

export interface RawStats {
  samples: number;
  distanceKm: number;
  denseKm: number;
  movingSeconds: number;
  trips: number;
  harshBraking: number;
  harshAcceleration: number;
  harshCornering: number;
  speeding: number;
}

export interface VehicleDrivingStyle {
  vehicleId: string;
  name: string;
  plate: string | null;
  fleetGroup: string | null;
  /** Where the numbers come from: OneTrack's own calculation on the GPS positions, or Radius Velocity's finished report. */
  source: "onetrack" | "velocity";
  /** What found the harsh events: the device's own sensor (Green Driving), the GPS positions, or Velocity's devices. */
  eventSource: "device" | "gps" | "velocity";
  /** For "device": the moment its own measurement started, which is where the count (and the hours it is judged by) begins. */
  measuredSince: string | null;
  /** How the scores were worked out: Velocity's events-per-hour formula, or OneTrack's original incidents-per-100-km. */
  scoring: "per_hour" | "per_100km";
  /** GPS reports analysed in the period. 0 means there is no data, not perfect driving. */
  samples: number;
  distanceKm: number;
  /** Hours spent moving. */
  drivingHours: number;
  trips: number;
  quality: DrivingQuality;
  scores: DrivingScores | null;
  /** Incident counts; null for the harsh categories when they can't be detected. */
  incidents: {
    harshBraking: number | null;
    harshAcceleration: number | null;
    harshCornering: number | null;
    speeding: number;
  };
  /** What the speeding score is worked out from: the limit of each road (the stored totals, once the period is covered), or one limit for the vehicle. Only in the app's calculation. */
  speedingBasis?: "road" | "limit" | "velocity";
  /** How it drove against the limits of the roads: percentages of time and distance over them, and the tolls it used. Only in the app's calculation. */
  road?: RoadSummary | null;
  /** Incidents per 100 km driven (what the scores are based on); null without enough distance. */
  incidentsPer100Km: {
    harshBraking: number | null;
    harshAcceleration: number | null;
    harshCornering: number | null;
    speeding: number;
  } | null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Pure: raw aggregate numbers -> what the API returns for one vehicle. */
export function summarize(
  stats: RawStats | undefined,
  scoring: VehicleDrivingStyle["scoring"] = "per_100km",
  /** How little driving is too little to score (a single day of the trend is judged with less than a whole period). */
  least: { hours: number; km: number } = { hours: VELOCITY_METHOD.minHours, km: MIN_DISTANCE_KM },
  /** The speeding score worked out another way (by the share of the time over the limit of the road), instead of from the count. */
  speedingScore?: number,
): Omit<VehicleDrivingStyle, "vehicleId" | "name" | "plate" | "fleetGroup" | "source" | "eventSource" | "measuredSince"> {
  const noIncidents = { harshBraking: 0, harshAcceleration: 0, harshCornering: 0, speeding: 0 };
  if (!stats || stats.samples === 0) {
    return { scoring, samples: 0, distanceKm: 0, drivingHours: 0, trips: 0, quality: "no_data", scores: null, incidents: noIncidents, incidentsPer100Km: null };
  }

  const base = {
    scoring,
    samples: stats.samples,
    distanceKm: round1(stats.distanceKm),
    drivingHours: round1(stats.movingSeconds / 3600),
    trips: stats.trips,
  };

  // Whether the device reported densely enough to see harsh events at all. With no distance to
  // judge by (parked), there is nothing to contradict the counts, so they stand.
  const detectable = stats.distanceKm === 0 || stats.denseKm / stats.distanceKm >= MIN_DENSE_SHARE;

  const hours = stats.movingSeconds / 3600;
  const tooShort = scoring === "per_hour" ? hours < least.hours : stats.distanceKm < least.km;
  if (tooShort) {
    // Too short to score — but the raw counts are still returned, so a caller can add up many
    // short stretches and score the total with the same formula.
    return {
      ...base,
      quality: "insufficient_data",
      scores: null,
      incidents: detectable
        ? {
            harshBraking: stats.harshBraking,
            harshAcceleration: stats.harshAcceleration,
            harshCornering: stats.harshCornering,
            speeding: stats.speeding,
          }
        : { harshBraking: null, harshAcceleration: null, harshCornering: null, speeding: stats.speeding },
      incidentsPer100Km: null,
    };
  }

  const per100 = (n: number) => round1((n / stats.distanceKm) * 100);

  const perHour = scoring === "per_hour";
  const speeding = speedingScore ?? (perHour ? velocityScore(stats.speeding, hours, "speeding") : scoreFromRate(per100(stats.speeding)));
  const harsh = detectable
    ? {
        harshBraking: perHour ? velocityScore(stats.harshBraking, hours, "braking") : scoreFromRate(per100(stats.harshBraking)),
        harshAcceleration: perHour ? velocityScore(stats.harshAcceleration, hours, "acceleration") : scoreFromRate(per100(stats.harshAcceleration)),
        harshCornering: perHour ? velocityScore(stats.harshCornering, hours, "cornering") : scoreFromRate(per100(stats.harshCornering)),
      }
    : { harshBraking: null, harshAcceleration: null, harshCornering: null };

  const available = [speeding, harsh.harshBraking, harsh.harshAcceleration, harsh.harshCornering].filter(
    (n): n is number => n !== null,
  );
  const overall = Math.round(available.reduce((sum, n) => sum + n, 0) / available.length);

  return {
    ...base,
    quality: detectable ? "full" : "speeding_only",
    scores: { overall, ...harsh, speeding, grade: scoreGrade(overall) },
    incidents: detectable
      ? { harshBraking: stats.harshBraking, harshAcceleration: stats.harshAcceleration, harshCornering: stats.harshCornering, speeding: stats.speeding }
      : { harshBraking: null, harshAcceleration: null, harshCornering: null, speeding: stats.speeding },
    incidentsPer100Km: detectable
      ? {
          harshBraking: per100(stats.harshBraking),
          harshAcceleration: per100(stats.harshAcceleration),
          harshCornering: per100(stats.harshCornering),
          speeding: per100(stats.speeding),
        }
      : { harshBraking: null, harshAcceleration: null, harshCornering: null, speeding: per100(stats.speeding) },
  };
}

/**
 * A stretch of one vehicle's life with one device: what that device recorded in `from`..`to` belongs to the vehicle `key`. A vehicle that
 * changed device has one stretch per device, and its numbers are those of all of them together, in time order.
 */
export interface Segment {
  key: string;
  deviceId: string;
  from: Date;
  to: Date;
}

const segmentValues = (segments: readonly Segment[]) =>
  sql.join(
    segments.map((seg) => sql`(${seg.key}::text, ${seg.deviceId}::uuid, ${seg.from}::timestamptz, ${seg.to}::timestamptz)`),
    sql`, `,
  );

/** Shared SQL: the reports of the segments (`posall`, `pos` without the ones that have no fix), and consecutive-report pairs with the derived gap, heading change and distance. */
function pairsCte(segments: readonly Segment[]) {
  return sql`
    segs(key, device_id, f, t) as (values ${segmentValues(segments)}),
    posall as (
      select sg.key, p.ts, p.lat, p.lng, p.speed, p.angle
      from positions p join segs sg on p.device_id = sg.device_id and p.ts >= sg.f and p.ts <= sg.t
    ),
    pos as (select * from posall where lat <> 0 or lng <> 0),
    s as (
      select key, ts, lat, lng, speed, angle,
             lag(ts) over w as p_ts, lag(speed) over w as p_speed, lag(angle) over w as p_angle,
             lag(lat) over w as p_lat, lag(lng) over w as p_lng
      from pos
      window w as (partition by key order by ts)
    ), t as (
      select *,
             extract(epoch from (ts - p_ts)) as dt,
             least(abs(angle - p_angle), 360 - abs(angle - p_angle)) as angle_delta,
             6371 * 2 * asin(sqrt(least(1,
               power(sin(radians(lat - p_lat) / 2), 2)
               + cos(radians(p_lat)) * cos(radians(lat)) * power(sin(radians(lng - p_lng) / 2), 2)))) as seg_km
      from s
    )`;
}

/** The three harsh events, as conditions on a pair of consecutive reports (`t`); `calibrated` for the app's own thresholds. */
function harshRules(calibrated: boolean) {
  const limit = calibrated ? CALIBRATED : { braking: HARSH_BRAKING_MS2, acceleration: HARSH_ACCELERATION_MS2, cornering: HARSH_CORNERING_MS2 };
  const gap = sql`dt >= ${MIN_REPORT_GAP_S} and dt <= ${MAX_DENSE_GAP_S}`;
  return {
    braking: sql`${gap} and p_speed - speed >= ${MIN_SPEED_CHANGE_KMH} and (p_speed - speed) / 3.6 / dt >= ${limit.braking}`,
    acceleration: sql`${gap} and speed - p_speed >= ${MIN_SPEED_CHANGE_KMH} and (speed - p_speed) / 3.6 / dt >= ${limit.acceleration}`,
    cornering: sql`${gap} and speed >= ${MIN_CORNERING_SPEED_KMH} and p_speed >= ${MIN_CORNERING_SPEED_KMH}
      and ((speed + p_speed) / 2.0 / 3.6) * radians(angle_delta) / dt >= ${limit.cornering}`,
    /** Hits of one kind closer than this are one manoeuvre; below zero every hit counts. */
    sameManoeuvre: sql.raw(`interval '${calibrated ? CALIBRATED.sameManoeuvreS : -1} seconds'`),
  };
}

/** One device's own numbers over a window (the device is the key). */
export async function queryStats(deviceIds: string[], from: Date, to: Date, speedLimitKmh: number): Promise<Map<string, RawStats>> {
  return queryStatsForSegments(
    deviceIds.map((deviceId) => ({ key: deviceId, deviceId, from, to })),
    speedLimitKmh,
  );
}

/** The numbers of each key (a vehicle) over its segments, which together make up its history whatever devices it carried. */
export async function queryStatsForSegments(segments: readonly Segment[], speedLimitKmh: number, calibrated = false): Promise<Map<string, RawStats>> {
  if (segments.length === 0) return new Map();
  const rules = harshRules(calibrated);
  const plausible = sql`seg_km / (dt / 3600.0) < ${MAX_PLAUSIBLE_KMH}`;

  const { rows } = await db.execute<{
    key: string;
    samples: number;
    km: number;
    dense_km: number;
    moving_s: number;
    braking: number;
    acceleration: number;
    cornering: number;
    speeding: number;
    trips: number;
  }>(sql`
    with ${pairsCte(segments)}, r as (
      select *, sum(case when speed > ${speedLimitKmh} and not coalesce(p_speed > ${speedLimitKmh}, false) then 1 else 0 end)
                  over (partition by key order by ts) as run_id
      from t
    ), runs as (
      -- a stretch over the limit counts once, and only if it lasts: single-report GPS blips don't
      select key, count(*)::int as speeding
      from (
        select key, run_id from r
        where speed > ${speedLimitKmh}
        group by key, run_id
        having extract(epoch from (max(ts) - min(ts))) >= ${MIN_SPEEDING_STRETCH_S}
      ) q
      group by key
    ), trips as (
      select key, (count(*) filter (where p is null or ts - p >= interval '${sql.raw(String(TRIP_STOP_MINUTES))} minutes'))::int as trips
      from (
        select key, ts, lag(ts) over (partition by key order by ts) as p
        from posall
        where speed > 0
      ) m
      group by key
    ), agg as (
      select key,
             count(*)::int as samples,
             coalesce(sum(case when dt > 0 and dt <= ${MAX_TRACKED_GAP_S} and ${plausible} then seg_km end), 0)::float as km,
             coalesce(sum(case when dt > 0 and dt <= ${MAX_DENSE_GAP_S} and ${plausible} then seg_km end), 0)::float as dense_km,
             coalesce(sum(case when speed > ${MOVING_SPEED_KMH} and dt > 0 and dt <= ${MAX_TRACKED_GAP_S} then dt end), 0)::float as moving_s
      from t
      group by key
    ), hits as (
      select key, ts, 'b' as kind from t where ${rules.braking}
      union all select key, ts, 'a' from t where ${rules.acceleration}
      union all select key, ts, 'c' from t where ${rules.cornering}
    ), harsh as (
      select key,
             (count(*) filter (where kind = 'b'))::int as braking,
             (count(*) filter (where kind = 'a'))::int as acceleration,
             (count(*) filter (where kind = 'c'))::int as cornering
      from (select key, ts, kind, lag(ts) over (partition by key, kind order by ts) as prev from hits) h
      where prev is null or ts - prev > ${rules.sameManoeuvre}
      group by key
    )
    select a.*, coalesce(harsh.braking, 0) as braking, coalesce(harsh.acceleration, 0) as acceleration, coalesce(harsh.cornering, 0) as cornering,
           coalesce(runs.speeding, 0) as speeding, coalesce(trips.trips, 0) as trips
    from agg a
    left join harsh on harsh.key = a.key
    left join runs on runs.key = a.key
    left join trips on trips.key = a.key
  `);

  return new Map(
    rows.map((r) => [
      r.key,
      {
        samples: r.samples,
        distanceKm: r.km,
        denseKm: r.dense_km,
        movingSeconds: r.moving_s,
        trips: r.trips,
        harshBraking: r.braking,
        harshAcceleration: r.acceleration,
        harshCornering: r.cornering,
        speeding: r.speeding,
      },
    ]),
  );
}

/** The speeding score from the share of the time over the limit of the road; undefined when too little of it was on a known road. */
export function speedingShareScore(road: { overS: number; knownS: number } | undefined): number | undefined {
  if (!road || road.knownS < MIN_KNOWN_FOR_SHARE_S) return undefined;
  return Math.max(0, Math.min(100, Math.round(100 - SPEEDING_POINTS_PER_PCT * ((100 * road.overS) / road.knownS))));
}

/** Harsh-driving events the device itself reported (Teltonika Green Driving, AVL 253: 1 acceleration, 2 braking, 3 cornering). */
export interface DeviceEventCounts {
  harshAcceleration: number;
  harshBraking: number;
  harshCornering: number;
}

/** The device may repeat an event record while it lasts: records of one type closer than this are the same event. */
const SAME_EVENT_WITHIN_S = 5;

/** One device's own events over a window (the device is the key). */
export async function queryGreenDrivingCounts(deviceIds: string[], from: Date, to: Date): Promise<Map<string, DeviceEventCounts>> {
  return queryGreenDrivingCountsForSegments(deviceIds.map((deviceId) => ({ key: deviceId, deviceId, from, to })));
}

/** The device-reported harsh events of each key (a vehicle) over its segments. */
export async function queryGreenDrivingCountsForSegments(segments: readonly Segment[]): Promise<Map<string, DeviceEventCounts>> {
  const out = new Map<string, DeviceEventCounts>();
  if (segments.length === 0) return out;
  const { rows } = await db.execute<{ key: string; kind: number; n: number }>(sql`
    with segs(key, device_id, f, t) as (values ${segmentValues(segments)})
    select key, kind, count(*)::int as n from (
      select sg.key, (p.io_data->>'253')::int as kind, p.ts,
             lag(p.ts) over (partition by sg.key, (p.io_data->>'253') order by p.ts) as prev
      from positions p join segs sg on p.device_id = sg.device_id and p.ts >= sg.f and p.ts <= sg.t
      where (p.io_data->>'253') in ('1', '2', '3')
    ) e
    where prev is null or ts - prev > interval '${sql.raw(String(SAME_EVENT_WITHIN_S))} seconds'
    group by key, kind
  `);
  for (const r of rows) {
    const counts = out.get(r.key) ?? { harshAcceleration: 0, harshBraking: 0, harshCornering: 0 };
    if (r.kind === 1) counts.harshAcceleration = r.n;
    else if (r.kind === 2) counts.harshBraking = r.n;
    else if (r.kind === 3) counts.harshCornering = r.n;
    out.set(r.key, counts);
  }
  return out;
}

const cache = new Map<string, { expiresAt: number; value: VehicleDrivingStyle[] }>();

/** Forget the finished numbers (a vehicle's own speed limit changed: every window it is in would show the old one). */
export function clearDrivingStyleCache(): void {
  trendCache.clear();
  cache.clear();
}

export interface DrivingStyleQuery {
  orgId: string;
  allowedArea?: string | null;
  /** Restrict to one vehicle; omitted = the whole fleet. */
  vehicleId?: string;
  /** Window ending now; ignored when `from` is given. */
  days: number;
  /** Start of the window; overrides `days`. */
  from?: Date;
  /** End of the window (only with `from`); omitted = now. The caller has already validated it. */
  to?: Date;
  speedLimitKmh: number;
  /** The in-app calculation: a vehicle with its own speed limit is judged by it, and `speedLimitKmh` is only for the rest. The public API leaves it off: the limit it is given is the limit. */
  useVehicleLimits?: boolean;
  /** Velocity mode (the app's Conducción page): Velocity's own scores for the vehicles it tracks and Velocity's formula for the rest; the public API keeps OneTrack's original calculation. */
  preferVelocity?: boolean;
  /**
   * The in-app calculation of speeding by the limit of each road (stored by services/roadDriving.service.ts): the speeding score and its
   * incidents come from it once the stored totals cover the whole window (until then the vehicle's limit is used), and every vehicle
   * gets the percentages in `road`, those of Velocity's included. The public API leaves it off.
   */
  useRoadLimits?: boolean;
  /** With `useRoadLimits`: also say how many tolls each vehicle used (only for clients that have Peajes). */
  includeTolls?: boolean;
}

export interface DrivingStyleResult {
  /** null when an exact from/to window was requested. */
  days: number | null;
  speedLimitKmh: number;
  from: Date;
  to: Date;
  vehicles: VehicleDrivingStyle[];
}

/** A stretch that ended long ago can't change (barring late-arriving buffered reports). */
const CLOSED_WINDOW_AFTER_MS = 10 * 60_000;
const CLOSED_WINDOW_CACHE_TTL_MS = 60 * 60_000;

/**
 * Pure: swaps in Velocity's own numbers for the vehicles it reports on (matched by plate). The rest keep OneTrack's calculation. The
 * counts per place and time of each incident are not part of Velocity's report, so `incidentsPer100Km` is null for these.
 */
export function applyVelocityScores(vehicles: VehicleDrivingStyle[], velocity: Map<string, VelocityVehicleScores>): VehicleDrivingStyle[] {
  return vehicles.map((v) => {
    const plate = (v.plate ?? "").replace(/\s+/g, "").toUpperCase();
    const own = plate ? velocity.get(plate) : undefined;
    if (!own) return v;
    return {
      ...v,
      source: "velocity",
      eventSource: "velocity",
      measuredSince: null,
      scoring: "per_hour",
      distanceKm: round1(own.distanceKm),
      drivingHours: round1(own.drivingHours),
      trips: own.trips,
      quality: "full",
      scores: {
        overall: own.overall,
        harshBraking: own.braking,
        harshAcceleration: own.acceleration,
        harshCornering: own.cornering,
        speeding: own.speeding,
        grade: scoreGrade(own.overall),
      },
      incidents: {
        harshBraking: own.events.braking,
        harshAcceleration: own.events.acceleration,
        harshCornering: own.events.cornering,
        speeding: own.events.speeding,
      },
      incidentsPer100Km: null,
      ...(v.speedingBasis ? { speedingBasis: "velocity" as const } : {}),
    };
  });
}

export async function getDrivingStyle(query: DrivingStyleQuery): Promise<DrivingStyleResult> {
  const exactWindow = query.from !== undefined && query.to !== undefined;
  const to = query.to ?? new Date();
  const from = query.from ?? new Date(to.getTime() - query.days * 24 * 60 * 60 * 1000);
  const result = (vehicles: VehicleDrivingStyle[]): DrivingStyleResult => ({
    days: exactWindow ? null : query.days,
    speedLimitKmh: query.speedLimitKmh,
    from,
    to,
    vehicles,
  });

  // Exact windows are keyed by both ends; `days`/since-midnight requests keep their original key.
  const windowKey = exactWindow ? `${from.toISOString()}..${to.toISOString()}` : (query.from?.toISOString() ?? query.days);
  const scoring: VehicleDrivingStyle["scoring"] = query.preferVelocity ? "per_hour" : "per_100km";
  const cacheKey = `${query.orgId}|${query.allowedArea ?? ""}|${query.vehicleId ?? "*"}|${windowKey}|${query.speedLimitKmh}|${scoring}|${query.useVehicleLimits ? "own" : "one"}|${query.useRoadLimits ? (query.includeTolls ? "roadt" : "road") : "-"}`;
  const withVelocity = async (own: VehicleDrivingStyle[]): Promise<VehicleDrivingStyle[]> => {
    if (!query.preferVelocity) return own;
    const velocity = await fetchVelocityScores(from, to);
    return velocity && velocity.size > 0 ? applyVelocityScores(own, velocity) : own;
  };

  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return result(await withVelocity(cached.value));

  const fleet = (await listVehiclesForOrg(query.orgId, query.allowedArea)).filter(
    (v) => !query.vehicleId || v.id === query.vehicleId,
  );
  // Each vehicle's numbers are those of every device it carried, while it was on it (see vehicleAssignment.service). A vehicle with no
  // record at all falls back to the device it has now.
  const assignments = await getAssignmentWindows(fleet.map((v) => v.id));
  const segmentsOf = (v: (typeof fleet)[number], start: Date): Segment[] => {
    const windows = assignments.get(v.id) ?? (v.deviceId ? [{ deviceId: v.deviceId, from: new Date(0), to: null }] : []);
    return clipWindows(windows, start, to).map((w) => ({ key: v.id, deviceId: w.deviceId, from: w.from, to: w.to ?? to }));
  };
  const segments = fleet.flatMap((v) => segmentsOf(v, from));
  const limitOf = new Map(fleet.map((v) => [v.id, query.useVehicleLimits && v.speedLimitKmh ? v.speedLimitKmh : query.speedLimitKmh] as const));
  // One pass over the positions per distinct limit (usually one or two), each with the vehicles judged by it.
  const byLimit = new Map<number, Segment[]>();
  for (const seg of segments) {
    const limit = limitOf.get(seg.key)!;
    byLimit.set(limit, [...(byLimit.get(limit) ?? []), seg]);
  }
  const statsByVehicle = new Map<string, RawStats>();
  // The app judges with its calibrated rules and its own detection; the public API keeps the original ones.
  const calibrated = !!query.useRoadLimits;
  for (const stats of await Promise.all([...byLimit].map(([limit, segs]) => queryStatsForSegments(segs, limit, calibrated)))) {
    for (const [key, value] of stats) statsByVehicle.set(key, value);
  }

  // Velocity's method counts the events the DEVICE detects: where a tracker measures them itself (Green Driving switched on), its own
  // events replace the ones found in the GPS, over the hours since it started (never over hours it was not measuring). A vehicle that
  // carried several devices in the window keeps the GPS numbers: there is no single device whose own count could stand for it.
  // Not in the app's calibrated rules: the trackers' factory thresholds count many times what Velocity's accelerometers do.
  const measuredSince = new Map<string, Date>();
  if (scoring === "per_hour" && !calibrated) {
    const deviceIds = [...new Set(segments.map((seg) => seg.deviceId))];
    const measuring = new Map(
      (
        await db
          .select({ id: devices.id, since: devices.greenDrivingSince })
          .from(devices)
          .where(and(inArray(devices.id, deviceIds.length > 0 ? deviceIds : ["00000000-0000-0000-0000-000000000000"]), isNotNull(devices.greenDrivingSince)))
      ).map((row) => [row.id, row.since] as const),
    );
    for (const v of fleet) {
      const own = segments.filter((seg) => seg.key === v.id);
      const only = own.length === 1 ? own[0]! : undefined;
      const since = only ? measuring.get(only.deviceId) : undefined;
      if (!only || !since) continue;
      const start = since > only.from ? since : only.from;
      if (start >= only.to) continue;
      const segment = { ...only, from: start };
      const [gps, events] = await Promise.all([queryStatsForSegments([segment], limitOf.get(v.id)!), queryGreenDrivingCountsForSegments([segment])]);
      const mine = gps.get(v.id);
      // Too few hours measured yet to judge by: the GPS-based score stands until there are.
      if (!mine || mine.movingSeconds / 3600 < VELOCITY_METHOD.minHours) continue;
      const counts = events.get(v.id) ?? { harshAcceleration: 0, harshBraking: 0, harshCornering: 0 };
      statsByVehicle.set(v.id, { ...mine, denseKm: mine.distanceKm, ...counts });
      measuredSince.set(v.id, start);
    }
  }

  // Speeding by the limit of each road, from what the background job stored: once the stored totals reach back to the start of the window
  // they replace the count by one limit (a vehicle that did not drive has none: nothing over a limit). Before that, the count stands.
  let roadTotals: Awaited<ReturnType<typeof getRoadTotals>> | null = null;
  let roadComplete = false;
  if (query.useRoadLimits) {
    roadTotals = await getRoadTotals(fleet.map((v) => v.id), from, to);
    const since = await roadStatsSince();
    roadComplete = since !== null && since.getTime() <= from.getTime() + 24 * 60 * 60_000;
    if (roadComplete) {
      for (const v of fleet) {
        const stats = statsByVehicle.get(v.id);
        if (stats) statsByVehicle.set(v.id, { ...stats, speeding: roadTotals.get(v.id)?.stretches ?? 0 });
      }
    }
  }

  const vehicles: VehicleDrivingStyle[] = fleet.map((v) => ({
    ...(query.useRoadLimits
      ? { speedingBasis: roadComplete ? ("road" as const) : ("limit" as const), road: summarizeRoad(roadTotals?.get(v.id), !!query.includeTolls) }
      : {}),
    vehicleId: v.id,
    name: v.name,
    plate: v.plate,
    fleetGroup: v.fleetGroup,
    source: "onetrack" as const,
    eventSource: measuredSince.has(v.id) ? ("device" as const) : ("gps" as const),
    measuredSince: measuredSince.get(v.id)?.toISOString() ?? null,
    ...summarize(statsByVehicle.get(v.id), scoring, undefined, roadComplete ? speedingShareScore(roadTotals?.get(v.id)) : undefined),
  }));

  const closed = exactWindow && Date.now() - to.getTime() > CLOSED_WINDOW_AFTER_MS;
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!); // oldest first
  cache.set(cacheKey, { expiresAt: Date.now() + (closed ? CLOSED_WINDOW_CACHE_TTL_MS : CACHE_TTL_MS), value: vehicles });
  return result(await withVelocity(vehicles));
}

export type IncidentType = "harshBraking" | "harshAcceleration" | "harshCornering" | "speeding";

export interface DrivingIncident {
  type: IncidentType;
  ts: Date;
  lat: number;
  lng: number;
  /** Human-readable specifics, as shown in the app. */
  detail: string;
  /** The numbers behind `detail`, so a client can word it in its own language. */
  speed: number;
  fromSpeed: number | null;
  angleDelta: number | null;
  speedLimit: number;
}

/** The most incidents one request returns (the newest). */
export const MAX_INCIDENTS = 500;
/** How long after a window ends the stored stretches may still be missing, and the longest window worked out on the spot. */
const NOT_YET_STORED_MS = 45 * 60_000;
const LIVE_STRETCH_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Where and when each incident happened (newest MAX_INCIDENTS, returned oldest -> newest). `windows` are the devices the vehicle
 * carried and when, so a change of device does not hide the days before it.
 */
export async function getVehicleIncidents(
  windows: readonly DeviceWindow[],
  days: number,
  speedLimitKmh: number,
  /** The vehicle, to list its speeding by the limit of each road (when the stored totals cover the window) instead of by one limit. */
  roadOf?: string,
): Promise<DrivingIncident[]> {
  const to = new Date();
  const from = new Date(to.getTime() - days * 24 * 60 * 60 * 1000);
  return getIncidentsBetween(windows, from, to, speedLimitKmh, { roadOf, calibrated: roadOf !== undefined });
}

/**
 * The same, between two moments (a trip's, say): the harsh events found in the positions (unless `harsh` is false) and the speeding,
 * by the limit of each road when `roadOf` is the vehicle and the stored totals cover the window, otherwise by one limit.
 */
export async function getIncidentsBetween(
  windows: readonly DeviceWindow[],
  from: Date,
  to: Date,
  speedLimitKmh: number,
  options: { roadOf?: string; harsh?: boolean; calibrated?: boolean } = {},
): Promise<DrivingIncident[]> {
  const { roadOf, harsh = true, calibrated = false } = options;
  const rules = harshRules(calibrated);
  /** One kind of harsh event, each manoeuvre once. */
  const once = (select: SQL) => sql`select type, ts, lat, lng, from_speed, speed, angle_delta from (
    select e.*, lag(ts) over (order by ts) as prev from (${select}) e
  ) m where prev is null or ts - prev > ${rules.sameManoeuvre}`;
  const segments = clipWindows(windows, from, to).map((w) => ({ key: "vehicle", deviceId: w.deviceId, from: w.from, to: w.to ?? to }));
  if (segments.length === 0) return [];
  const since = roadOf ? await roadStatsSince() : null;
  const byRoad = roadOf !== undefined && since !== null && since.getTime() <= from.getTime() + 24 * 60 * 60 * 1000;

  const branches = [
    ...(harsh
      ? [
          once(sql`select 'harshBraking' as type, ts, lat, lng, p_speed as from_speed, speed, null::float as angle_delta from t where ${rules.braking}`),
          once(sql`select 'harshAcceleration' as type, ts, lat, lng, p_speed as from_speed, speed, null::float as angle_delta from t where ${rules.acceleration}`),
          once(sql`select 'harshCornering' as type, ts, lat, lng, null::integer as from_speed, speed, angle_delta::float as angle_delta from t where ${rules.cornering}`),
        ]
      : []),
    ...(byRoad ? [] : [sql`select 'speeding' as type, ts, lat, lng, null::integer as from_speed, speed, null::float as angle_delta from peaks`]),
  ];

  const rows =
    branches.length === 0
      ? []
      : (
          await db.execute<{
            type: IncidentType;
            ts: Date;
            lat: number;
            lng: number;
            from_speed: number | null;
            speed: number;
            angle_delta: number | null;
          }>(sql`
            with ${pairsCte(segments)}, r as (
              select *, sum(case when speed > ${speedLimitKmh} and not coalesce(p_speed > ${speedLimitKmh}, false) then 1 else 0 end)
                          over (order by ts) as run_id
              from t
            ), sustained as (
              select run_id from r where speed > ${speedLimitKmh}
              group by run_id having extract(epoch from (max(ts) - min(ts))) >= ${MIN_SPEEDING_STRETCH_S}
            ), peaks as (
              select distinct on (r.run_id) r.ts, r.lat, r.lng, r.speed
              from r join sustained using (run_id)
              where r.speed > ${speedLimitKmh}
              order by r.run_id, r.speed desc
            ), events as (
              ${sql.join(branches, sql` union all `)}
            )
            select * from events order by ts desc limit ${MAX_INCIDENTS}
          `)
        ).rows;

  // The job stores the stretches every half hour: a short window that ends just now (a trip that has just finished) is worked out here.
  const justNow = to.getTime() > Date.now() - NOT_YET_STORED_MS && to.getTime() - from.getTime() <= LIVE_STRETCH_WINDOW_MS;
  const stretches = byRoad ? (justNow ? await computeStretches(windows, from, to) : await getSpeedingStretches(roadOf!, from, new Date(to.getTime() + 1))) : [];
  const fromRoads = stretches.map(
    (r): DrivingIncident => ({
      type: "speeding",
      ts: r.startedAt,
      lat: r.lat,
      lng: r.lng,
      detail: `${r.peakSpeed} km/h (límite ${r.limitKmh})`,
      speed: r.peakSpeed,
      fromSpeed: null,
      angleDelta: null,
      speedLimit: r.limitKmh,
    }),
  );

  const found = rows
    .map((r): DrivingIncident => {
      const detail =
        r.type === "harshCornering"
          ? `Giro de ${Math.round(r.angle_delta ?? 0)}° a ${Math.round(r.speed)} km/h`
          : r.type === "speeding"
            ? `${Math.round(r.speed)} km/h (límite ${speedLimitKmh})`
            : `${Math.round(r.from_speed ?? 0)} → ${Math.round(r.speed)} km/h`;
      // `detail` stays for old readers; the app builds its own sentence, in the person's language, from the numbers.
      return {
        type: r.type,
        ts: new Date(r.ts),
        lat: r.lat,
        lng: r.lng,
        detail,
        speed: Math.round(r.speed),
        fromSpeed: r.from_speed === null || r.from_speed === undefined ? null : Math.round(r.from_speed),
        angleDelta: r.angle_delta === null || r.angle_delta === undefined ? null : Math.round(r.angle_delta),
        speedLimit: speedLimitKmh,
      };
    })
    .reverse();
  if (fromRoads.length === 0) return found;
  // The harsh events are the newest MAX_INCIDENTS of them; with the stretches over the limit of the road in, the list is cut again.
  return [...found, ...fromRoads].sort((a, b) => a.ts.getTime() - b.ts.getTime()).slice(-MAX_INCIDENTS);
}

/** The least driving a single day of the trend is scored with: the whole period needs hours, a day only enough not to be noise. */
const TREND_LEAST = { hours: 0.5, km: 10 };

export interface TrendDay {
  /** YYYY-MM-DD, Italian time. */
  day: string;
  drivingHours: number;
  distanceKm: number;
  /** The day's scores; null for a day with too little driving to judge (or none). */
  scores: Pick<DrivingScores, "overall" | "speeding" | "harshBraking" | "harshAcceleration" | "harshCornering"> | null;
}

const trendCache = new Map<string, { expiresAt: number; value: TrendDay[] }>();

/**
 * How a vehicle's score went day by day over the last `days` days (today included), worked out as the period's score is in the app:
 * Velocity's formula with the calibrated rules, and speeding by the share of the time over the limit of each road once the stored totals
 * cover the period. One pass over the positions, grouped by day.
 */
export async function getVehicleTrend(
  vehicle: { id: string; deviceId: string | null; speedLimitKmh: number | null },
  days: number,
  speedLimitKmh: number,
  now = new Date(),
): Promise<TrendDay[]> {
  const limit = vehicle.speedLimitKmh ?? speedLimitKmh;
  const today = romeDay(now);
  const first = addDays(today, -(days - 1));
  const key = `${vehicle.id}|${first}|${today}|${limit}`;
  const cached = trendCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const list = Array.from({ length: days }, (_, i) => addDays(first, i));
  const from = startOfRomeDay(first);
  const windows = (await getAssignmentWindows([vehicle.id])).get(vehicle.id) ?? (vehicle.deviceId ? [{ deviceId: vehicle.deviceId, from: new Date(0), to: null }] : []);
  const segments: Segment[] = list.flatMap((day) => {
    const start = startOfRomeDay(day);
    const end = new Date(Math.min(startOfRomeDay(addDays(day, 1)).getTime() - 1, now.getTime()));
    return clipWindows(windows, start, end).map((w) => ({ key: day, deviceId: w.deviceId, from: w.from, to: w.to ?? end }));
  });
  const stats = await queryStatsForSegments(segments, limit, true);

  // Speeding by the limit of each road, as the period's score judges it, once the stored totals reach back to the first day.
  const since = await roadStatsSince();
  const shareByDay = new Map<string, { overS: number; knownS: number }>();
  if (since !== null && since.getTime() <= from.getTime() + 24 * 60 * 60 * 1000) {
    for (const hour of await getRoadHours(vehicle.id, from, new Date(now.getTime() + 1))) {
      const day = romeDay(hour.hour);
      const sum = shareByDay.get(day) ?? { overS: 0, knownS: 0 };
      shareByDay.set(day, { overS: sum.overS + hour.overS, knownS: sum.knownS + hour.knownS });
    }
    const perDay = new Map<string, number>();
    for (const stretch of await getSpeedingStretches(vehicle.id, from, new Date(now.getTime() + 1))) {
      const day = romeDay(stretch.startedAt);
      perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
    for (const [day, mine] of stats) stats.set(day, { ...mine, speeding: perDay.get(day) ?? 0 });
  }

  const value = list.map((day): TrendDay => {
    const summary = summarize(stats.get(day), "per_hour", TREND_LEAST, speedingShareScore(shareByDay.get(day)));
    return {
      day,
      drivingHours: summary.drivingHours,
      distanceKm: summary.distanceKm,
      scores: summary.scores
        ? {
            overall: summary.scores.overall,
            speeding: summary.scores.speeding,
            harshBraking: summary.scores.harshBraking,
            harshAcceleration: summary.scores.harshAcceleration,
            harshCornering: summary.scores.harshCornering,
          }
        : null,
    };
  });
  if (trendCache.size >= CACHE_MAX_ENTRIES) trendCache.delete(trendCache.keys().next().value!);
  trendCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
  return value;
}
