import { and, asc, gte, inArray, lt } from "drizzle-orm";
import { db } from "../db/client.js";
import { vehicleSpeedingStretches } from "../db/schema/index.js";
import { isAfterHours } from "./alertEvaluation.service.js";
import { addDays, listDailyKm, romeDay, startOfRomeDay } from "./dailyKm.service.js";
import { listRegisteredBeacons } from "./driverBeacon.service.js";
import { listVehicleUsages, UNKNOWN_END_HOURS, type VehicleUsage } from "./driverDirectory.service.js";
import { identifyDrivers, type Scan } from "./driverIdentification.js";
import { FLEET_TIME_ZONE } from "./fleetTime.js";
import { listGeofencesForOrg } from "./geofence.service.js";
import { getBeaconScans, getIdleStretches, getMovementTrace, getPlacePasses, zoneVisits } from "./reportsActivity.js";
import { getSettings } from "./settings.service.js";
import { getVehicleTrips, type Trip } from "./trips.service.js";
import { listVehiclesForOrg } from "./vehicle.service.js";
import { getVehicleDeviceWindows } from "./vehicleAssignment.service.js";

/**
 * The reports a fleet manager asks for as a table and as an Excel file: how each vehicle was used day by day, its kilometres (also split
 * between work and private), its speeding, the trips outside working hours, the engine left running, who drove, the comings and goings at the
 * client's places, and which vehicles were by an address. One builder per report gives a plain table (columns and rows); the screen shows it and
 * services/reportsExcel.ts writes the same table to a spreadsheet, so what is seen is what is downloaded.
 */

export const REPORT_TYPES = [
  "uso-diario",
  "chilometraggio",
  "eccessi-velocita",
  "fuori-orario",
  "motore-acceso",
  "zone",
  "conducenti",
  "lavoro-privato",
  "passaggi",
] as const;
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
  /** Several picked vehicles (the automatic reports). */
  vehicleIds?: readonly string[];
  fleetGroup?: string;
  language?: ReportLanguage;
  /** For "passaggi": the point asked about, how near counts, and how the person named it. */
  point?: { lat: number; lng: number; radiusMeters: number; label?: string };
}

/** Standing with the engine on counts from this long: shorter is a traffic light or a quick drop. */
const MIN_IDLE_SECONDS = 5 * 60;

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
    idle: "Acceso da fermo (min)",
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
    "motore-acceso": "Motore acceso da fermo",
    zone: "Entrate e uscite dai luoghi",
    conducenti: "Orari dei conducenti",
    "lavoro-privato": "Km di lavoro e privati",
    passaggi: "Chi è passato di qui",
    from: "Inizio",
    until: "Fine",
    minutes: "Minuti",
    place: "Luogo",
    entry: "Entrata",
    exit: "Uscita",
    stay: "Permanenza (min)",
    driver: "Conducente",
    source: "Riconosciuto da",
    sourceService: "Registro servizi",
    sourceBeacon: "Beacon",
    workKm: "Km di lavoro",
    privateKm: "Km privati",
    privateShare: "% privati",
    arrival: "Arrivo",
    departure: "Partenza",
    distance: "Distanza minima (m)",
    client: "Cliente",
    notesIdle: "Soste di almeno 5 minuti con il motore acceso (quadro inserito e velocità zero).",
    notesZones: "Luoghi e geofence salvati in OneTrack. Senza ora di entrata: il veicolo era già dentro all'inizio del periodo; senza ora di uscita: era ancora dentro alla fine.",
    notesNoZones: "Non ci sono luoghi salvati: creali in Luoghi e geofence.",
    notesDrivers: "Il conducente viene dal registro dei servizi o, se manca, dal beacon sentito durante il viaggio. Le ore sono quelle di guida, non tutta la giornata di lavoro.",
    notesUnknownDriver: "Viaggi senza conducente riconosciuto: {trips} ({km} km). Non compaiono nella tabella.",
    notesWork: "Di lavoro: i km percorsi nell'orario di lavoro impostato in Impostazioni; privati: quelli fuori orario. È una stima basata sull'orario.",
    notesPasses: "Veicoli passati entro {radius} m da: {place}.",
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
    idle: "Parado con motor (min)",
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
    "motore-acceso": "Motor encendido en parado",
    zone: "Entradas y salidas de los lugares",
    conducenti: "Horarios por conductor",
    "lavoro-privato": "Km de trabajo y personales",
    passaggi: "Quién pasó por aquí",
    from: "Inicio",
    until: "Fin",
    minutes: "Minutos",
    place: "Lugar",
    entry: "Entrada",
    exit: "Salida",
    stay: "Permanencia (min)",
    driver: "Conductor",
    source: "Reconocido por",
    sourceService: "Registro de servicios",
    sourceBeacon: "Beacon",
    workKm: "Km de trabajo",
    privateKm: "Km personales",
    privateShare: "% personales",
    arrival: "Llegada",
    departure: "Salida",
    distance: "Distancia mínima (m)",
    client: "Cliente",
    notesIdle: "Paradas de al menos 5 minutos con el motor encendido (contacto puesto y velocidad cero).",
    notesZones: "Lugares y geocercas guardados en OneTrack. Sin hora de entrada: el vehículo ya estaba dentro al empezar el periodo; sin hora de salida: seguía dentro al terminar.",
    notesNoZones: "No hay lugares guardados: créalos en Lugares y geocercas.",
    notesDrivers: "El conductor sale del registro de servicios o, si falta, del beacon escuchado durante el viaje. Las horas son de conducción, no de toda la jornada.",
    notesUnknownDriver: "Viajes sin conductor reconocido: {trips} ({km} km). No aparecen en la tabla.",
    notesWork: "De trabajo: los km hechos en el horario de trabajo definido en Ajustes; personales: los de fuera de horario. Es una estimación según el horario.",
    notesPasses: "Vehículos que pasaron a menos de {radius} m de: {place}.",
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
    .filter((v) => (!query.vehicleId || v.id === query.vehicleId) && (!query.vehicleIds || query.vehicleIds.includes(v.id)) && (!query.fleetGroup || v.fleetGroup === query.fleetGroup))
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

/**
 * The day as stretches in minutes from its midnight, for the 24-hour bar on screen: "m450-490;i840-853" is moving from 07:30 to 08:10,
 * then standing with the engine on. The rest of the day is stopped. It is not a column, so the files leave it out.
 */
export function dayBar(day: string, moving: ReadonlyArray<{ startedAt: Date; endedAt: Date }>, idle: ReadonlyArray<{ startedAt: Date; endedAt: Date }>): { bar: string; idleMinutes: number } {
  const start = startOfRomeDay(day).getTime();
  const end = startOfRomeDay(addDays(day, 1)).getTime();
  const inDay = (list: ReadonlyArray<{ startedAt: Date; endedAt: Date }>) =>
    list.flatMap(({ startedAt, endedAt }) => {
      const from = Math.max(start, startedAt.getTime());
      const to = Math.min(end, endedAt.getTime());
      return startedAt.getTime() < end && endedAt.getTime() > start ? [{ from, to }] : [];
    });
  const stretch = (kind: "m" | "i") => ({ from, to }: { from: number; to: number }) => {
    const first = Math.min(1439, Math.floor((from - start) / 60_000));
    return `${kind}${first}-${Math.max(first + 1, Math.min(1440, Math.ceil((to - start) / 60_000)))}`;
  };
  const standing = inDay(idle);
  return {
    bar: [...inDay(moving).map(stretch("m")), ...standing.map(stretch("i"))].join(";"),
    idleMinutes: Math.round(standing.reduce((sum, { from, to }) => sum + (to - from), 0) / 60_000),
  };
}

async function dailyUsage(query: ReportQuery): Promise<ReportTable> {
  const text = TEXT[query.language ?? "it"];
  const vehicles = await fleetOf(query);
  const { start, end } = periodOf(query);
  const trips = await tripsByVehicle(vehicles, start, end);
  const used = vehicles.filter((v) => trips.get(v.id)?.length);
  const idle = new Map(
    await inParallel(used, 4, async (vehicle) => {
      const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
      return [vehicle.id, await getIdleStretches(windows, start, new Date(end.getTime() - 1), MIN_IDLE_SECONDS)] as const;
    }),
  );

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
      // The whole of the vehicle's period: a drive or a halt that ran past midnight shows on both days.
      const { bar, idleMinutes } = dayBar(day, trips.get(vehicle.id) ?? [], idle.get(vehicle.id) ?? []);
      rows.push({
        day,
        ...identityCells(vehicle),
        trips: list.length,
        km: round1(km),
        driving: Math.round(seconds / 60),
        idle: idleMinutes,
        bar,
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
      { key: "idle", label: text.idle, type: "int" },
      { key: "firstStart", label: text.firstStart, type: "time" },
      { key: "lastEnd", label: text.lastEnd, type: "time" },
      { key: "maxSpeed", label: text.maxSpeed, type: "int" },
      { key: "avgSpeed", label: text.avgSpeed, type: "dec1" },
    ],
    rows,
    [text.notesDaily, text.notesIdle, text.notesVelocity],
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

const mapsLink = (lat: number, lng: number): Cell => ({ text: `${lat.toFixed(5)}, ${lng.toFixed(5)}`, url: `https://www.google.com/maps?q=${lat},${lng}` });

const byDayAndTime = (key: string) => (a: Record<string, Cell>, b: Record<string, Cell>) =>
  String(a.day).localeCompare(String(b.day)) || String(a[key] ?? "").localeCompare(String(b[key] ?? "")) || String(a.vehicle).localeCompare(String(b.vehicle));

async function idling(query: ReportQuery): Promise<ReportTable> {
  const text = TEXT[query.language ?? "it"];
  const vehicles = await fleetOf(query);
  const { start, end } = periodOf(query);
  const perVehicle = await inParallel(vehicles, 4, async (vehicle) => {
    const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
    const stretches = await getIdleStretches(windows, start, new Date(end.getTime() - 1), MIN_IDLE_SECONDS);
    return stretches.map((s): Record<string, Cell> => ({
      day: romeDay(s.startedAt),
      ...identityCells(vehicle),
      from: clock(s.startedAt),
      until: clock(s.endedAt),
      minutes: Math.round(s.seconds / 60),
      position: mapsLink(s.lat, s.lng),
    }));
  });

  return base(
    "motore-acceso",
    query,
    [
      { key: "day", label: text.day, type: "date" },
      ...identity(text),
      { key: "from", label: text.from, type: "time" },
      { key: "until", label: text.until, type: "time" },
      { key: "minutes", label: text.minutes, type: "int" },
      { key: "position", label: text.position, type: "link" },
    ],
    perVehicle.flat().sort(byDayAndTime("from")),
    [text.notesIdle],
  );
}

async function zones(query: ReportQuery): Promise<ReportTable> {
  const text = TEXT[query.language ?? "it"];
  const vehicles = await fleetOf(query);
  const { start, end } = periodOf(query);
  const places = await listGeofencesForOrg(query.orgId);
  const perVehicle = places.length
    ? await inParallel(vehicles, 2, async (vehicle) => {
        const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
        const trace = await getMovementTrace(windows, start, new Date(end.getTime() - 1));
        // Checking a way against big official zones is work: let the server answer others between one vehicle and the next.
        await new Promise((resolve) => setImmediate(resolve));
        return zoneVisits(trace, places).map((visit): Record<string, Cell> => ({
          day: romeDay((visit.enteredAt ?? visit.leftAt)!),
          ...identityCells(vehicle),
          place: visit.zone,
          entry: visit.enteredAt ? clock(visit.enteredAt) : null,
          exit: visit.leftAt ? clock(visit.leftAt) : null,
          stay: visit.enteredAt && visit.leftAt ? Math.round((visit.leftAt.getTime() - visit.enteredAt.getTime()) / 60_000) : null,
        }));
      })
    : [];
  const rows = perVehicle.flat().sort((a, b) => String(a.day).localeCompare(String(b.day)) || String(a.entry ?? a.exit).localeCompare(String(b.entry ?? b.exit)));

  return base(
    "zone",
    query,
    [
      { key: "day", label: text.day, type: "date" },
      ...identity(text),
      { key: "place", label: text.place, type: "text" },
      { key: "entry", label: text.entry, type: "time" },
      { key: "exit", label: text.exit, type: "time" },
      { key: "stay", label: text.stay, type: "int" },
    ],
    rows,
    [places.length ? text.notesZones : text.notesNoZones, ...(places.length ? [text.notesVelocity] : [])],
  );
}

/** Who drove a trip: the service that covers most of it, otherwise the registered beacon heard through it. */
function driverOfTrip(
  trip: Trip,
  usages: readonly VehicleUsage[],
  scans: readonly Scan[],
  beacons: ReadonlyMap<string, string>,
): { name: string; source: "service" | "beacon" } | null {
  let best: { name: string; overlap: number } | null = null;
  for (const usage of usages) {
    const from = Date.parse(usage.from);
    const to = usage.to ? Date.parse(usage.to) : from + UNKNOWN_END_HOURS * 3_600_000;
    const overlap = Math.min(to, trip.endedAt.getTime()) - Math.max(from, trip.startedAt.getTime());
    if (overlap > 0 && (!best || overlap > best.overlap)) best = { name: usage.driver.name, overlap };
  }
  if (best) return { name: best.name, source: "service" };
  const during = scans.filter((scan) => scan.ts >= trip.startedAt.getTime() && scan.ts <= trip.endedAt.getTime());
  const heard = during.length ? identifyDrivers(during, new Set(beacons.keys())).get(during[0]!.vehicleId)?.driver : null;
  return heard ? { name: beacons.get(heard.beaconId)!, source: "beacon" } : null;
}

async function driverHours(query: ReportQuery): Promise<ReportTable> {
  const text = TEXT[query.language ?? "it"];
  const vehicles = await fleetOf(query);
  const { start, end } = periodOf(query);
  const trips = await tripsByVehicle(vehicles, start, end);
  const beacons = new Map((await listRegisteredBeacons(query.orgId)).map((b) => [b.beaconId, b.driverName]));

  type Sheet = { day: string; driver: string; vehicle: ReportVehicle; sources: Set<"service" | "beacon">; trips: Trip[] };
  const sheets = new Map<string, Sheet>();
  const unknown = { trips: 0, km: 0 };
  await inParallel(vehicles, 4, async (vehicle) => {
    const list = trips.get(vehicle.id) ?? [];
    if (list.length === 0) return;
    const usages = vehicle.plate ? await listVehicleUsages(query.orgId, vehicle.plate, start, end) : [];
    const scans = beacons.size ? await getBeaconScans(vehicle.id, await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId), start, end) : [];
    for (const trip of list) {
      const who = driverOfTrip(trip, usages, scans, beacons);
      if (!who) {
        unknown.trips += 1;
        unknown.km += trip.distanceKm;
        continue;
      }
      const day = romeDay(trip.startedAt);
      const key = `${who.name.toLowerCase()}|${day}|${vehicle.id}`;
      const sheet = sheets.get(key) ?? { day, driver: who.name, vehicle, sources: new Set(), trips: [] };
      sheet.sources.add(who.source);
      sheet.trips.push(trip);
      sheets.set(key, sheet);
    }
  });

  const rows = [...sheets.values()].map((sheet): Record<string, Cell> => {
    const list = [...sheet.trips].sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
    return {
      driver: sheet.driver,
      day: sheet.day,
      ...identityCells(sheet.vehicle),
      firstStart: clock(list[0]!.startedAt),
      lastEnd: clock(list[list.length - 1]!.endedAt),
      trips: list.length,
      driving: Math.round(list.reduce((sum, t) => sum + t.durationS, 0) / 60),
      km: round1(list.reduce((sum, t) => sum + t.distanceKm, 0)),
      source: [...sheet.sources].map((s) => (s === "service" ? text.sourceService : text.sourceBeacon)).join(" + "),
    };
  });
  rows.sort((a, b) => String(a.driver).localeCompare(String(b.driver)) || String(a.day).localeCompare(String(b.day)) || String(a.firstStart).localeCompare(String(b.firstStart)));

  return base(
    "conducenti",
    query,
    [
      { key: "driver", label: text.driver, type: "text" },
      { key: "day", label: text.day, type: "date" },
      ...identity(text),
      { key: "firstStart", label: text.firstStart, type: "time" },
      { key: "lastEnd", label: text.lastEnd, type: "time" },
      { key: "trips", label: text.trips, type: "int" },
      { key: "driving", label: text.driving, type: "int" },
      { key: "km", label: text.km, type: "dec1" },
      { key: "source", label: text.source, type: "text" },
    ],
    rows,
    [
      text.notesDrivers,
      ...(unknown.trips ? [text.notesUnknownDriver.replace("{trips}", String(unknown.trips)).replace("{km}", String(Math.round(unknown.km)))] : []),
      text.notesVelocity,
    ],
  );
}

async function workAndPrivate(query: ReportQuery): Promise<ReportTable> {
  const text = TEXT[query.language ?? "it"];
  const vehicles = await fleetOf(query);
  const { start, end } = periodOf(query);
  const settings = await getSettings(query.orgId);
  const trips = await tripsByVehicle(vehicles, start, end);

  const rows: ReportTable["rows"] = [];
  if (settings) {
    for (const vehicle of vehicles) {
      const list = trips.get(vehicle.id) ?? [];
      let total = 0;
      let personal = 0;
      for (const trip of list) {
        // A trip that crosses the end of the day's hours is split by the time it spent on each side.
        const share = Math.min(1, minutesOutsideHours(trip, settings.workingHours) / Math.max(1, Math.ceil(trip.durationS / 60)));
        total += trip.distanceKm;
        personal += trip.distanceKm * share;
      }
      if (total <= 0) continue;
      rows.push({
        ...identityCells(vehicle),
        trips: list.length,
        workKm: round1(total - personal),
        privateKm: round1(personal),
        km: round1(total),
        privateShare: Math.round((100 * personal) / total),
      });
    }
  }

  return base(
    "lavoro-privato",
    query,
    [
      ...identity(text),
      { key: "trips", label: text.trips, type: "int" },
      { key: "workKm", label: text.workKm, type: "dec1" },
      { key: "privateKm", label: text.privateKm, type: "dec1" },
      { key: "km", label: text.total, type: "dec1" },
      { key: "privateShare", label: text.privateShare, type: "int" },
    ],
    rows,
    [text.notesWork, text.notesVelocity],
  );
}

async function passes(query: ReportQuery): Promise<ReportTable> {
  const text = TEXT[query.language ?? "it"];
  const point = query.point;
  if (!point) throw new Error("The passes report needs a point");
  const vehicles = await fleetOf(query);
  const { start, end } = periodOf(query);
  const perVehicle = await inParallel(vehicles, 4, async (vehicle) => {
    const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
    const found = await getPlacePasses(windows, start, new Date(end.getTime() - 1), point, point.radiusMeters);
    return found.map((pass): Record<string, Cell> => ({
      day: romeDay(pass.startedAt),
      arrival: clock(pass.startedAt),
      departure: clock(pass.endedAt),
      stay: Math.round((pass.endedAt.getTime() - pass.startedAt.getTime()) / 60_000),
      ...identityCells(vehicle),
      distance: pass.closestMeters,
    }));
  });

  const place = point.label || `${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}`;
  return base(
    "passaggi",
    query,
    [
      { key: "day", label: text.day, type: "date" },
      { key: "arrival", label: text.arrival, type: "time" },
      { key: "departure", label: text.departure, type: "time" },
      { key: "stay", label: text.stay, type: "int" },
      ...identity(text),
      { key: "distance", label: text.distance, type: "int" },
    ],
    perVehicle.flat().sort(byDayAndTime("arrival")),
    [text.notesPasses.replace("{radius}", String(point.radiusMeters)).replace("{place}", place), text.notesVelocity],
  );
}

/**
 * OneSystec's own view of a report: one per client, put together, with the client's name beside each vehicle. Each client's report is made
 * with that client's settings and places.
 */
export function mergeReports(parts: ReadonlyArray<{ client: string; report: ReportTable }>, language: ReportLanguage = "it"): ReportTable {
  const first = parts[0]!.report;
  const at = first.columns.findIndex((column) => column.key === "vehicle");
  const columns = [...first.columns];
  columns.splice(at < 0 ? 0 : at, 0, { key: "client", label: TEXT[language].client, type: "text" });
  const rows = parts.flatMap(({ client, report }) => report.rows.map((row) => ({ ...row, client })));
  // The rows of a client are already in order: only put the clients' days and times back together (and the drivers' names).
  const order = ["driver", "day", "time", "from", "start", "entry", "arrival"].filter((key) => first.columns.some((column) => column.key === key));
  if (order.length) {
    rows.sort((a: Record<string, Cell>, b: Record<string, Cell>) => {
      for (const key of order) {
        const by = String(a[key] ?? "").localeCompare(String(b[key] ?? ""));
        if (by !== 0) return by;
      }
      return 0;
    });
  }
  // A client without places saying so is noise once the others have theirs.
  const notes = [...new Set(parts.flatMap(({ report }) => report.notes))].filter((note) => rows.length === 0 || note !== TEXT[language].notesNoZones);
  return { ...first, columns, rows, notes };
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
    case "motore-acceso":
      return idling(query);
    case "zone":
      return zones(query);
    case "conducenti":
      return driverHours(query);
    case "lavoro-privato":
      return workAndPrivate(query);
    case "passaggi":
      return passes(query);
  }
}
