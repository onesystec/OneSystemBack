import type { AvlRecord } from "../tcp-server/codec8/types.js";
import { AVL_ID } from "../tcp-server/codec8/avlIds.js";
import { DEMO_ROUTES, type DemoRoute } from "./demoRoutes.js";

/**
 * The invented vehicles of the demonstration company (the account Google Play's reviewers sign in with), and what their trackers
 * would have said at any moment: each one drives out from the depot, stops, drives back and stops again, round the clock. Everything
 * here is worked out from the time alone, so a server that was down fills in what it missed exactly as it would have been.
 */
export interface DemoVehicle {
  imei: string;
  name: string;
  plate: string;
  brand: string;
  model: string;
  route: number;
  /** Seconds this vehicle is ahead in its round, so they are not all moving at once. */
  offsetS: number;
  stopAwayS: number;
  stopHomeS: number;
}

const vehicle = (n: number, name: string, brand: string, model: string, offsetMin: number, awayMin: number, homeMin: number): DemoVehicle => ({
  imei: `demo-${String(n).padStart(4, "0")}`,
  name,
  plate: `DM${String(n).padStart(3, "0")}XX`,
  brand,
  model,
  route: n - 1,
  offsetS: offsetMin * 60,
  stopAwayS: awayMin * 60,
  stopHomeS: homeMin * 60,
});

export const DEMO_VEHICLES: readonly DemoVehicle[] = [
  vehicle(1, "Furgone Prati", "Fiat", "Ducato", 0, 20, 35),
  vehicle(2, "Furgone EUR", "Ford", "Transit", 17, 30, 25),
  vehicle(3, "Camioncino Tor Vergata", "Iveco", "Daily", 41, 25, 50),
  vehicle(4, "Auto commerciale", "Volkswagen", "Caddy", 63, 15, 30),
  vehicle(5, "Furgone Fiera", "Mercedes-Benz", "Sprinter", 29, 35, 45),
  vehicle(6, "Pronto intervento", "Renault", "Kangoo", 52, 10, 20),
];

/** Rounds are counted from here. */
const EPOCH_S = Date.UTC(2026, 0, 1) / 1000;
const DRIVING_EVERY_S = 20;
const PARKED_EVERY_S = 300;

interface Leg {
  fromS: number;
  toS: number;
  fromM: number;
  metres: number;
  speed: number;
  a: readonly [number, number, number];
  b: readonly [number, number, number];
}

function metresBetween(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return Math.hypot((b[0] - a[0]) * 111_320, (b[1] - a[1]) * 111_320 * Math.cos((a[0] * Math.PI) / 180));
}

/** The stretches of a route with the moment each is driven: always under the road's limit. */
function legsOf(route: DemoRoute): { legs: Leg[]; seconds: number; metres: number } {
  const legs: Leg[] = [];
  let seconds = 0;
  let metres = 0;
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]!;
    const b = route[i]!;
    const length = metresBetween(a, b);
    if (length === 0) continue;
    const speed = Math.round(Math.min(b[2] * 0.82, 95) * (0.85 + 0.15 * Math.abs(Math.sin(i * 1.7))));
    const duration = length / (speed / 3.6);
    legs.push({ fromS: seconds, toS: seconds + duration, fromM: metres, metres: length, speed, a, b });
    seconds += duration;
    metres += length;
  }
  return { legs, seconds, metres };
}

const ROUTE_LEGS = DEMO_ROUTES.map(legsOf);

export interface DemoState {
  lat: number;
  lng: number;
  speed: number;
  angle: number;
  driving: boolean;
  odometerM: number;
}

export function demoStateAt(v: DemoVehicle, atMs: number): DemoState {
  const { legs, seconds, metres } = ROUTE_LEGS[v.route]!;
  const round = 2 * seconds + v.stopAwayS + v.stopHomeS;
  const since = atMs / 1000 - EPOCH_S + v.offsetS;
  const rounds = Math.floor(since / round);
  const t = since - rounds * round;
  const done = rounds * 2 * metres;

  const back = t >= seconds + v.stopAwayS;
  const alongS = back ? t - seconds - v.stopAwayS : t;
  if (alongS >= seconds) {
    // Parked: at the far end, or back at the depot.
    const leg = back ? legs[0]! : legs[legs.length - 1]!;
    const point = back ? leg.a : leg.b;
    return { lat: point[0], lng: point[1], speed: 0, angle: 0, driving: false, odometerM: Math.round(done + (back ? 2 : 1) * metres) };
  }

  // On the way back the same road is driven from its far end.
  const position = back ? seconds - alongS : alongS;
  const leg = legs.find((l) => position <= l.toS) ?? legs[legs.length - 1]!;
  const part = (position - leg.fromS) / (leg.toS - leg.fromS);
  const [from, to] = back ? [leg.b, leg.a] : [leg.a, leg.b];
  const angle = (Math.atan2((to[1] - from[1]) * Math.cos((from[0] * Math.PI) / 180), to[0] - from[0]) * 180) / Math.PI;
  const along = leg.fromM + part * leg.metres;
  return {
    lat: leg.a[0] + part * (leg.b[0] - leg.a[0]),
    lng: leg.a[1] + part * (leg.b[1] - leg.a[1]),
    speed: leg.speed,
    angle: Math.round((angle + 360) % 360),
    driving: true,
    odometerM: Math.round(done + (back ? 2 * metres - along : along)),
  };
}

/** What the vehicle's tracker records after `fromMs` and up to `toMs`: often while driving, now and then while parked, and at each start and stop. */
export function demoRecords(v: DemoVehicle, fromMs: number, toMs: number): AvlRecord[] {
  const step = DRIVING_EVERY_S * 1000;
  const records: AvlRecord[] = [];
  for (let ts = Math.floor(fromMs / step) * step + step; ts <= toMs; ts += step) {
    const state = demoStateAt(v, ts);
    const changed = state.driving !== demoStateAt(v, ts - step).driving;
    if (!state.driving && !changed && ts % (PARKED_EVERY_S * 1000) !== 0) continue;
    const on = state.driving ? 1 : 0;
    records.push({
      timestamp: new Date(ts),
      priority: changed ? 1 : 0,
      gps: { latitude: state.lat, longitude: state.lng, altitude: 40, angle: state.angle, satellites: 11, speed: state.speed },
      io: {
        eventId: changed ? AVL_ID.IGNITION : 0,
        elements: new Map<number, number>([
          [AVL_ID.IGNITION, on],
          [AVL_ID.MOVEMENT, on],
          [AVL_ID.TOTAL_ODOMETER, state.odometerM],
          [AVL_ID.EXTERNAL_VOLTAGE, on ? 14_100 : 12_600],
          [AVL_ID.BATTERY_VOLTAGE, 4_100],
          [AVL_ID.GSM_SIGNAL, 5],
        ]),
      },
    });
  }
  return records;
}
