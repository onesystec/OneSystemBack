import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { positions } from "../db/schema/index.js";
import { windowsCondition, type DeviceWindow } from "./position.service.js";

/**
 * A vehicle's trips: runs of movement separated by a stop of a few minutes, worked out from every position of the period (not the
 * thinned points the route is drawn with). The rule is the one the driving style counts trips by: a trip starts with a report in movement
 * that comes 3 minutes or more after the previous one in movement, and ends with the last report in movement before such a stop.
 * Distance is added up between consecutive reports of the trip, skipping a jump no vehicle could make.
 */
const TRIP_STOP_MINUTES = 3;
const MAX_PLAUSIBLE_KMH = 250;
/** GPS drift at a standstill reads as movement for a report or two: a "trip" of a few metres is not one. */
const MIN_TRIP_KM = 0.1;
/** The most trips a list on screen carries (the newest); the totals and the reports count them all. */
const MAX_LISTED_TRIPS = 1000;

export interface Trip {
  /** 1 for the oldest trip of the list. */
  index: number;
  startedAt: Date;
  endedAt: Date;
  durationS: number;
  distanceKm: number;
  maxSpeed: number;
  /** Average over the trip's duration (km/h). */
  avgSpeed: number;
  from: { lat: number; lng: number };
  to: { lat: number; lng: number };
  /** Seconds stopped since the previous trip ended; null for the first trip of the list. */
  stoppedBeforeS: number | null;
}

type TripRow = {
  started: Date;
  ended: Date;
  km: number;
  max_speed: number;
  from_lat: number;
  from_lng: number;
  to_lat: number;
  to_lng: number;
};

export async function getVehicleTrips(windows: readonly DeviceWindow[], from: Date, to?: Date): Promise<Trip[]> {
  const span = windowsCondition(windows, positions, from, to);
  if (!span) return [];
  const { rows } = await db.execute<TripRow>(sql`
    with m as (
      select ts, lat, lng, speed,
             lag(ts) over (order by ts) as p_ts, lag(lat) over (order by ts) as p_lat, lag(lng) over (order by ts) as p_lng
      from positions
      where ${span} and speed > 0 and (lat <> 0 or lng <> 0)
    ), g as (
      select *,
             sum(case when p_ts is null or ts - p_ts >= interval '${sql.raw(String(TRIP_STOP_MINUTES))} minutes' then 1 else 0 end) over (order by ts) as trip,
             extract(epoch from (ts - p_ts)) as dt,
             6371 * 2 * asin(sqrt(least(1,
               power(sin(radians(lat - p_lat) / 2), 2)
               + cos(radians(p_lat)) * cos(radians(lat)) * power(sin(radians(lng - p_lng) / 2), 2)))) as seg_km
      from m
    )
    select min(ts) as started, max(ts) as ended,
           coalesce(sum(seg_km) filter (where dt > 0 and dt < ${TRIP_STOP_MINUTES * 60} and seg_km / (dt / 3600.0) < ${MAX_PLAUSIBLE_KMH}), 0)::float as km,
           max(speed)::int as max_speed,
           (array_agg(lat order by ts))[1] as from_lat, (array_agg(lng order by ts))[1] as from_lng,
           (array_agg(lat order by ts desc))[1] as to_lat, (array_agg(lng order by ts desc))[1] as to_lng
    from g
    group by trip
    order by min(ts)
  `);

  const trips: Trip[] = [];
  let previousEnd: Date | null = null;
  for (const row of rows) {
    const startedAt = new Date(row.started);
    const endedAt = new Date(row.ended);
    if (row.km < MIN_TRIP_KM) continue;
    const durationS = Math.round((endedAt.getTime() - startedAt.getTime()) / 1000);
    trips.push({
      index: trips.length + 1,
      startedAt,
      endedAt,
      durationS,
      distanceKm: Math.round(row.km * 10) / 10,
      maxSpeed: row.max_speed,
      avgSpeed: durationS > 0 ? Math.round((row.km / (durationS / 3600)) * 10) / 10 : 0,
      from: { lat: row.from_lat, lng: row.from_lng },
      to: { lat: row.to_lat, lng: row.to_lng },
      stoppedBeforeS: previousEnd ? Math.round((startedAt.getTime() - previousEnd.getTime()) / 1000) : null,
    });
    previousEnd = endedAt;
  }
  return trips;
}

export interface TripTotals {
  trips: number;
  distanceKm: number;
  durationS: number;
}

/** What the screen shows of a period's trips: the newest ones to list (oldest first, numbered as listed) and what all of them add up to. */
export function listTrips(all: readonly Trip[]): { trips: Trip[]; totals: TripTotals } {
  return {
    trips: all.slice(-MAX_LISTED_TRIPS).map((trip, i) => ({ ...trip, index: i + 1 })),
    totals: {
      trips: all.length,
      distanceKm: Math.round(all.reduce((sum, trip) => sum + trip.distanceKm, 0) * 10) / 10,
      durationS: all.reduce((sum, trip) => sum + trip.durationS, 0),
    },
  };
}
