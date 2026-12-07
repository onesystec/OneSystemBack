import { and, asc, gte, inArray, lt } from "drizzle-orm";
import { db } from "../db/client.js";
import { vehicleSpeedingStretches } from "../db/schema/index.js";
import { isAfterHours } from "./alertEvaluation.service.js";
import { addDays, listDailyKm, romeDay, startOfRomeDay } from "./dailyKm.service.js";
import { FLEET_TIME_ZONE } from "./fleetTime.js";
import { getSettings } from "./settings.service.js";
import { getVehicleTrips, type Trip } from "./trips.service.js";
import { listVehiclesForOrg } from "./vehicle.service.js";
import { getVehicleDeviceWindows } from "./vehicleAssignment.service.js";

/**
 * The reports a fleet manager asks for as a table and as an Excel file: how each vehicle was used day by day, its kilometres, its speeding and
 * the trips outside working hours. One builder per report gives a plain table (columns and rows); the screen shows it and
 * services/reportsExcel.ts writes the same table to a spreadsheet, so what is seen is what is downloaded.
 */

export const REPORT_TYPES = ["uso-diario", "chilometraggio", "eccessi-velocita", "fuori-orario"] as const;
export type ReportType = (typeof REPORT_TYPES)[number];
export type ReportLanguage = "it" | "es";

/** How a column is shown: a day, a time of day, text, a whole number, a number with one decimal, or a link (its cell is `{ text, url }`). */
export type ColumnType = "text" | "date" | "time" | "int" | "dec1" | "link";
export type Cell = string | number | null | { text: string; url: string };

export interface ReportColumn {
  key: string;
  label: string;
  type: ColumnType;
}

export interface ReportTable {
  type: ReportType;
  title: string;
  /** The period, as days (YYYY-MM-DD) in Italy. */
  from: string;
  to: string;
  columns: ReportColumn[];
  rows: Array<Record<string, Cell>>;
  /** Lines to show under the table (what the numbers are, where they come from). */
  notes: string[];
}

export interface ReportQuery {
  orgId: string;
  allowedArea?: string | null;
  from: string;
  to: string;
  vehicleId?: string;
  fleetGroup?: string;
  language?: ReportLanguage;
}

/** A single vehicle may be asked over a long period; a whole fleet, a month (each vehicle's trips are read from its positions). */
export const MAX_FLEET_DAYS = 31;
export const MAX_VEHICLE_DAYS = 93;

const TEXT = {
  it: {
    "uso-diario": "Uso giornaliero",
    chilometraggio: "Chilometraggio",
    "eccessi-velocita": "Eccessi di velocità",
    "fuori-orario": "Viaggi fuori orario",
    day: "Data",
    vehicle: "Veicolo",
    plate: "Targa",
    fleet: "Flotta",
    trips: "Viaggi",
    km: "Km",
    driving: "Tempo di guida (min)",
    firstStart: "Prima partenza",
    lastEnd: "Ultimo arrivo",
    maxSpeed: "Vel. max (km/h)",
    avgSpeed: "Vel. media (km/h)",
    total: "Totale km",
    time: "Ora",
    speed: "Velocità (km/h)",
    limit: "Limite (km/h)",
    over: "Eccesso (km/h)",
    duration: "Durata (s)",
    position: "Posizione",
    start: "Partenza",
    end: "Arrivo",
    tripMinutes: "Durata (min)",
    outside: "Fuori orario (min)",
    notesDaily: "Un viaggio è un tratto in movimento tra due soste di almeno 3 minuti; conta nel giorno in cui è iniziato. Orari e giorni sono quelli italiani.",
    notesKm: "Chilometri per giorno calcolati dalle posizioni GPS; il giorno in corso si aggiorna ogni mezz'ora.",
    notesSpeeding: "Tratti oltre il limite della strada che sono durati almeno 10 secondi. Limiti stradali: © OpenStreetMap contributors.",
    notesAfterHours: "Viaggi (o parti di viaggio) fuori dall'orario di lavoro impostato in Impostazioni.",
    notesVelocity: "I dispositivi Radius Velocity conservano le posizioni solo per circa una settimana: i viaggi di periodi più vecchi non compaiono.",
  },
  es: {
    "uso-diario": "Uso diario",
    chilometraggio: "Kilometraje",
    "eccessi-velocita": "Excesos de velocidad",
    "fuori-orario": "Viajes fuera de horario",
    day: "Fecha",
    vehicle: "Vehículo",
    plate: "Matrícula",
    fleet: "Flota",
    trips: "Viajes",
    km: "Km",
    driving: "Tiempo de conducción (min)",
    firstStart: "Primera salida",
    lastEnd: "Última llegada",
    maxSpeed: "Vel. máx. (km/h)",
    avgSpeed: "Vel. media (km/h)",
    total: "Total km",
    time: "Hora",
    speed: "Velocidad (km/h)",
    limit: "Límite (km/h)",
    over: "Exceso (km/h)",
    duration: "Duración (s)",
    position: "Posición",
    start: "Salida",
    end: "Llegada",
    tripMinutes: "Duración (min)",
    outside: "Fuera de horario (min)",
    notesDaily: "Un viaje es un tramo en movimiento entre dos paradas de al menos 3 minutos; cuenta en el día en que empezó. Horas y días son los de Italia.",
    notesKm: "Kilómetros por día calculados con las posiciones GPS; el día en curso se actualiza cada media hora.",
    notesSpeeding: "Tramos por encima del límite de la carretera que duraron al menos 10 segundos. Límites de carretera: © OpenStreetMap contributors.",
    notesAfterHours: "Viajes (o partes de un viaje) fuera del horario de trabajo definido en Ajustes.",
    notesVelocity: "Los dispositivos Radius Velocity solo guardan las posiciones cerca de una semana: los viajes de periodos más antiguos no aparecen.",
  },
} as const;

const timeFormat = new Intl.DateTimeFormat("en-GB", { timeZone: FLEET_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** "14:38" in Italy. */
const clock = (at: Date) => timeFormat.format(at);

interface ReportVehicle {
  id: string;
  name: string;
  plate: string | null;
  fleetGroup: string | null;
  deviceId: string | null;
}

async function fleetOf(query: ReportQuery): Promise<ReportVehicle[]> {
  const all = await listVehiclesForOrg(query.orgId, query.allowedArea);
  return all
    .filter((v) => (!query.vehicleId || v.id === query.vehicleId) && (!query.fleetGroup || v.fleetGroup === query.fleetGroup))
    .map((v) => ({ id: v.id, name: v.name, plate: v.plate, fleetGroup: v.fleetGroup, deviceId: v.deviceId }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The period as instants: from the start of its first day to the start of the day after its last, Italian time. */
function periodOf(query: ReportQuery): { start: Date; end: Date } {
  return { start: startOfRomeDay(query.from), end: startOfRomeDay(addDays(query.to, 1)) };
}

/** The days of the period, oldest first. */
export function daysOf(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
  return days;
}

/** The number of days of a period, both ends included. */
export function daysIn(from: string, to: string): number {
  return Math.round((new Date(`${to}T12:00:00Z`).getTime() - new Date(`${from}T12:00:00Z`).getTime()) / 86_400_000) + 1;
}

async function inParallel<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await work(items[index]!);
      }
    }),
  );
  return out;
}

/** Each vehicle's trips in the period (its positions are read one vehicle at a time, a few at once). */
async function tripsByVehicle(vehicles: readonly ReportVehicle[], start: Date, end: Date): Promise<Map<string, Trip[]>> {
  const rows = await inParallel(vehicles, 4, async (vehicle) => {
    const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
    // A trip that began before midnight on the last day belongs to it: the range ends at the very end of that day.
    return [vehicle.id, await getVehicleTrips(windows, start, new Date(end.getTime() - 1))] as const;
  });
  return new Map(rows);
}

const round1 = (n: number) => Math.round(n * 10) / 10;

function base(type: ReportType, query: ReportQuery, columns: ReportColumn[], rows: ReportTable["rows"], notes: string[]): ReportTable {
  const text = TEXT[query.language ?? "it"];
  return { type, title: text[type], from: query.from, to: query.to, columns, rows, notes };
}

const identity = (text: (typeof TEXT)["it"] | (typeof TEXT)["es"]): ReportColumn[] => [
  { key: "vehicle", label: text.vehicle, type: "text" },
  { key: "plate", label: text.plate, type: "text" },
  { key: "fleet", label: text.fleet, type: "text" },
];

const identityCells = (v: ReportVehicle): Record<string, Cell> => ({ vehicle: v.name, plate: v.plate, fleet: v.fleetGroup });

async function dailyUsage(query: ReportQuery): Promise<ReportTable> {
  const text = TEXT[query.language ?? "it"];
  const vehicles = await fleetOf(query);
  const { start, end } = periodOf(query);
  const trips = await tripsByVehicle(vehicles, start, end);

  const rows: ReportTable["rows"] = [];
  for (const vehicle of vehicles) {
    const byDay = new Map<string, Trip[]>();
    for (const trip of trips.get(vehicle.id) ?? []) {
      const day = romeDay(trip.startedAt);
      byDay.set(day, [...(byDay.get(day) ?? []), trip]);
    }
    for (const [day, list] of byDay) {
      const km = list.reduce((sum, trip) => sum + trip.distanceKm, 0);
      const seconds = list.reduce((sum, trip) => sum + trip.durationS, 0);
      rows.push({
        day,
        ...identityCells(vehicle),
        trips: list.length,
        km: round1(km),
        driving: Math.round(seconds / 60),
        firstStart: clock(list[0]!.startedAt),
        lastEnd: clock(list[list.length - 1]!.endedAt),
        maxSpeed: Math.max(...list.map((trip) => trip.maxSpeed)),
        avgSpeed: seconds > 0 ? round1(km / (seconds / 3600)) : 0,
      });
    }
  }
  rows.sort((a, b) => String(a.day).localeCompare(String(b.day)) || String(a.vehicle).localeCompare(String(b.vehicle)));

  return base(
    "uso-diario",
    query,
    [
      { key: "day", label: text.day, type: "date" },
      ...identity(text),
      { key: "trips", label: text.trips, type: "int" },
      { key: "km", label: text.km, type: "dec1" },
      { key: "driving", label: text.driving, type: "int" },
      { key: "firstStart", label: text.firstStart, type: "time" },
      { key: "lastEnd", label: text.lastEnd, type: "time" },
      { key: "maxSpeed", label: text.maxSpeed, type: "int" },
      { key: "avgSpeed", label: text.avgSpeed, type: "dec1" },
    ],
    rows,
    [text.notesDaily, text.notesVelocity],
  );
}

async function mileage(query: ReportQuery): Promise<ReportTable> {
  const text = TEXT[query.language ?? "it"];
  const vehicles = await fleetOf(query);
  const days = daysOf(query.from, query.to);
  const stored = await listDailyKm(
    vehicles.map((v) => v.id),
    addDays(query.from, -1),
  );

  const rows = vehicles.map((vehicle) => {
    const byDay = new Map((stored.get(vehicle.id) ?? []).map((row) => [row.day, row.km]));
    const cells: Record<string, Cell> = { ...identityCells(vehicle) };
    let total = 0;
    for (const day of days) {
      const km = round1(byDay.get(day) ?? 0);
      cells[`d_${day}`] = km;
      total += km;
    }
    cells.total = round1(total);
    return cells;
  });

  return base(
    "chilometraggio",
    query,
    [
      ...identity(text),
      ...days.map((day): ReportColumn => ({ key: `d_${day}`, label: `${day.slice(8, 10)}/${day.slice(5, 7)}`, type: "dec1" })),
      { key: "total", label: text.total, type: "dec1" },
    ],
    rows,
    [text.notesKm],
  );
}

async function speeding(query: ReportQuery): Promise<ReportTable> {
  const text = TEXT[query.language ?? "it"];
  const vehicles = await fleetOf(query);
  const { start, end } = periodOf(query);
  const byId = new Map(vehicles.map((v) => [v.id, v]));
  const stretches =
    vehicles.length === 0
      ? []
      : await db
          .select()
          .from(vehicleSpeedingStretches)
          .where(and(inArray(vehicleSpeedingStretches.vehicleId, [...byId.keys()]), gte(vehicleSpeedingStretches.startedAt, start), lt(vehicleSpeedingStretches.startedAt, end)))
          .orderBy(asc(vehicleSpeedingStretches.startedAt));

  const rows = stretches.map((s) => {
    const vehicle = byId.get(s.vehicleId)!;
    return {
      day: romeDay(s.startedAt),
      time: clock(s.startedAt),
      ...identityCells(vehicle),
      speed: s.peakSpeed,
      limit: s.limitKmh,
      over: s.peakSpeed - s.limitKmh,
      duration: s.durationS,
      position: { text: `${s.lat.toFixed(5)}, ${s.lng.toFixed(5)}`, url: `https://www.google.com/maps?q=${s.lat},${s.lng}` },
    } satisfies Record<string, Cell>;
  });

  return base(
    "eccessi-velocita",
    query,
    [
      { key: "day", label: text.day, type: "date" },
      { key: "time", label: text.time, type: "time" },
      ...identity(text),
      { key: "speed", label: text.speed, type: "int" },
      { key: "limit", label: text.limit, type: "int" },
      { key: "over", label: text.over, type: "int" },
      { key: "duration", label: text.duration, type: "int" },
      { key: "position", label: text.position, type: "link" },
    ],
    rows,
    [text.notesSpeeding],
  );
}

/** The minutes of a trip that fall outside the working hours (counted minute by minute, in Italian time). */
export function minutesOutsideHours(trip: Pick<Trip, "startedAt" | "endedAt">, workingHours: Parameters<typeof isAfterHours>[1]): number {
  let outside = 0;
  for (let at = trip.startedAt.getTime(); at < trip.endedAt.getTime(); at += 60_000) {
    if (isAfterHours(new Date(at), workingHours)) outside += 1;
  }
  return outside;
}

async function afterHours(query: ReportQuery): Promise<ReportTable> {
  const text = TEXT[query.language ?? "it"];
  const vehicles = await fleetOf(query);
  const { start, end } = periodOf(query);
  const settings = await getSettings(query.orgId);
  const trips = await tripsByVehicle(vehicles, start, end);

  const rows: ReportTable["rows"] = [];
  if (settings) {
    for (const vehicle of vehicles) {
      for (const trip of trips.get(vehicle.id) ?? []) {
        const outside = minutesOutsideHours(trip, settings.workingHours);
        if (outside < 1) continue;
        rows.push({
          day: romeDay(trip.startedAt),
          ...identityCells(vehicle),
          start: clock(trip.startedAt),
          end: clock(trip.endedAt),
          tripMinutes: Math.max(1, Math.round(trip.durationS / 60)),
          outside,
          km: trip.distanceKm,
        });
      }
    }
  }
  rows.sort((a, b) => String(a.day).localeCompare(String(b.day)) || String(a.start).localeCompare(String(b.start)) || String(a.vehicle).localeCompare(String(b.vehicle)));

  return base(
    "fuori-orario",
    query,
    [
      { key: "day", label: text.day, type: "date" },
      ...identity(text),
      { key: "start", label: text.start, type: "time" },
      { key: "end", label: text.end, type: "time" },
      { key: "tripMinutes", label: text.tripMinutes, type: "int" },
      { key: "outside", label: text.outside, type: "int" },
      { key: "km", label: text.km, type: "dec1" },
    ],
    rows,
    [text.notesAfterHours, text.notesVelocity],
  );
}

export async function buildReport(type: ReportType, query: ReportQuery): Promise<ReportTable> {
  switch (type) {
    case "uso-diario":
      return dailyUsage(query);
    case "chilometraggio":
      return mileage(query);
    case "eccessi-velocita":
      return speeding(query);
    case "fuori-orario":
      return afterHours(query);
  }
}
