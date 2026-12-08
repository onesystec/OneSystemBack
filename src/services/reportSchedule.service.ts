import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { reportSchedules, type ReportSchedule } from "../db/schema/index.js";
import { logger } from "../config/logger.js";
import { findUserById } from "./auth.service.js";
import { addDays, romeDay } from "./dailyKm.service.js";
import { canEmailLoginCodes, sendReportEmail } from "./email.service.js";
import { isPlatformUser } from "./platform.service.js";
import { REPORT_TYPES, type ReportType } from "./reports.service.js";
import { reportToXlsx } from "./reportsExcel.js";
import { buildScopedReport } from "./reportScope.js";
import { getUserModules } from "./userModules.service.js";

export const FREQUENCIES = ["daily", "weekly", "monthly"] as const;
export type Frequency = (typeof FREQUENCIES)[number];

/** "passaggi" asks about a point, so it cannot go out by itself. */
export const SCHEDULABLE_TYPES: readonly ReportType[] = REPORT_TYPES.filter((type) => type !== "passaggi");

/** Nothing goes out before this hour in Italy. */
const SEND_FROM_HOUR = 7;
const MAX_FAILURES = 3;

const romeHour = (at: Date) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Rome", hour: "2-digit", hourCycle: "h23" }).format(at));

/** The last whole day, week (Monday to Sunday) or month before `today`. */
export function lastPeriod(frequency: Frequency, today: string): { from: string; to: string } {
  if (frequency === "daily") {
    const yesterday = addDays(today, -1);
    return { from: yesterday, to: yesterday };
  }
  if (frequency === "weekly") {
    const sinceMonday = (new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7;
    const monday = addDays(today, -sinceMonday);
    return { from: addDays(monday, -7), to: addDays(monday, -1) };
  }
  const to = addDays(`${today.slice(0, 7)}-01`, -1);
  return { from: `${to.slice(0, 7)}-01`, to };
}

/** Which vehicles a schedule is about: one group, some picked ones, or (empty) all the person sees. */
export interface ScheduleVehicles {
  fleetGroup?: string | null;
  vehicleIds?: string[] | null;
}

export async function listSchedules(userId: string): Promise<Array<{ type: string; frequency: string; fleetGroup: string | null; vehicleIds: string[] | null }>> {
  return db
    .select({ type: reportSchedules.reportType, frequency: reportSchedules.frequency, fleetGroup: reportSchedules.fleetGroup, vehicleIds: reportSchedules.vehicleIds })
    .from(reportSchedules)
    .where(eq(reportSchedules.userId, userId));
}

/**
 * Sets or (with null) removes the automatic send of one report. The first one goes out when the next period closes; changing only which
 * vehicles it is about does not move that.
 */
export async function setSchedule(userId: string, type: ReportType, frequency: Frequency | null, vehicles: ScheduleVehicles = {}, now = new Date()): Promise<void> {
  if (!frequency) {
    await db.delete(reportSchedules).where(and(eq(reportSchedules.userId, userId), eq(reportSchedules.reportType, type)));
    return;
  }
  const values = {
    frequency,
    fleetGroup: vehicles.fleetGroup || null,
    vehicleIds: vehicles.vehicleIds?.length ? vehicles.vehicleIds : null,
    lastPeriod: lastPeriod(frequency, romeDay(now)).from,
    failures: 0,
  };
  await db
    .insert(reportSchedules)
    .values({ userId, reportType: type, ...values })
    .onConflictDoUpdate({
      target: [reportSchedules.userId, reportSchedules.reportType],
      set: { ...values, lastPeriod: sql`case when ${reportSchedules.frequency} = excluded.frequency then ${reportSchedules.lastPeriod} else excluded.last_period end` },
    });
}

const italianDay = (value: string) => `${value.slice(8, 10)}/${value.slice(5, 7)}/${value.slice(0, 4)}`;

/** Builds and sends one report as the person would see it today. False only when it is worth trying again. */
async function send(schedule: ReportSchedule, period: { from: string; to: string }): Promise<boolean> {
  const user = await findUserById(schedule.userId);
  const type = schedule.reportType as ReportType;
  if (!user || !SCHEDULABLE_TYPES.includes(type)) return true;
  // A section taken away from the person takes its automatic reports with it.
  if (!(await getUserModules(user.id)).includes("historial")) return true;
  const everyone = !user.allowedArea && (user.role === "owner" || user.role === "admin") && (await isPlatformUser(user.id));
  const language = user.language === "es" ? "es" : "it";
  // The choice only narrows: the report is still made on what the person sees today.
  const vehicles = { fleetGroup: schedule.fleetGroup ?? undefined, vehicleIds: schedule.vehicleIds ?? undefined };
  const report = await buildScopedReport(type, { ...period, ...vehicles, orgId: user.orgId, allowedArea: user.allowedArea, everyone, language });
  const when = period.from === period.to ? italianDay(period.from) : `${italianDay(period.from)} - ${italianDay(period.to)}`;
  return sendReportEmail(
    user.email,
    { title: report.title, period: when, rows: report.rows.length, filename: `onetrack-${type}-${period.from}_${period.to}.xlsx`, content: await reportToXlsx(report), automatic: true },
    language,
  );
}

/** Sends whatever is due. Each period is claimed before it is sent, so two runs can never send it twice. */
export async function sendDueReports(now = new Date()): Promise<number> {
  if (!canEmailLoginCodes() || romeHour(now) < SEND_FROM_HOUR) return 0;
  const today = romeDay(now);
  let sent = 0;
  for (const schedule of await db.select().from(reportSchedules)) {
    const period = lastPeriod(schedule.frequency as Frequency, today);
    if (schedule.lastPeriod === period.from) continue;
    const claimed = await db
      .update(reportSchedules)
      .set({ lastPeriod: period.from })
      .where(and(eq(reportSchedules.id, schedule.id), ne(reportSchedules.lastPeriod, period.from)))
      .returning({ id: reportSchedules.id });
    if (!claimed.length) continue;
    const done = await send(schedule, period).catch((err) => {
      logger.error({ err, schedule: schedule.id }, "Automatic report failed");
      return false;
    });
    if (done) sent += 1;
    const failures = done ? 0 : schedule.failures + 1;
    // After a few tries the period is left behind: the next one starts clean.
    const retry = !done && failures < MAX_FAILURES;
    await db
      .update(reportSchedules)
      .set({ failures: retry ? failures : 0, ...(retry ? { lastPeriod: schedule.lastPeriod } : {}) })
      .where(eq(reportSchedules.id, schedule.id));
  }
  return sent;
}
