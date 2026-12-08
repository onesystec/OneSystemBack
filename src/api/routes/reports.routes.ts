import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { findUserById } from "../../services/auth.service.js";
import { romeDay } from "../../services/dailyKm.service.js";
import { canEmailLoginCodes, sendReportEmail } from "../../services/email.service.js";
import { daysIn, MAX_FLEET_DAYS, MAX_VEHICLE_DAYS, REPORT_TYPES, type ReportTable, type ReportType } from "../../services/reports.service.js";
import { reportToXlsx } from "../../services/reportsExcel.js";
import { FREQUENCIES, listSchedules, SCHEDULABLE_TYPES, setSchedule } from "../../services/reportSchedule.service.js";
import { buildScopedReport } from "../../services/reportScope.js";
import { owningClientOfVehicle, requireAuth, requireModule, seesAllClients } from "../middlewares/auth.middleware.js";

const AUTH: Array<Record<string, string[]>> = [{ bearerAuth: [] }];
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
/** Reports a person may have emailed to themselves in an hour. */
const EMAILS_PER_HOUR = 10;

const scheduleSchema = z
  .object({ frequency: z.enum(["off", ...FREQUENCIES]), fleetGroup: z.string().min(1).max(100).nullish(), vehicleIds: z.array(z.string().uuid()).min(1).max(500).nullish() })
  .refine((value) => !(value.fleetGroup && value.vehicleIds), "A group or picked vehicles, not both");

/** Only a person on their own account may have reports sent by themselves: not an API key, nor someone looking into a client's. */
const canSchedule = (request: FastifyRequest) => canEmailLoginCodes() && !request.apiKeyId && !request.user.viewAs && !request.user.actingAs && !request.user.gmnl;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => !Number.isNaN(new Date(`${value}T12:00:00Z`).getTime()), "not a day");
const querySchema = z.object({
  from: day,
  to: day,
  vehicleId: z.string().uuid().optional(),
  fleetGroup: z.string().max(100).optional(),
  format: z.enum(["json", "xlsx"]).default("json"),
  lang: z.enum(["it", "es"]).default("it"),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  radius: z.coerce.number().int().min(30).max(2000).default(150),
  place: z.string().max(200).optional(),
});

const QUERY_DOC = {
  type: "object",
  required: ["from", "to"],
  properties: {
    from: { type: "string", description: "Primer día, YYYY-MM-DD (hora de Italia)" },
    to: { type: "string", description: "Último día, YYYY-MM-DD (hora de Italia)" },
    vehicleId: { type: "string", format: "uuid", description: "Un solo vehículo; sin él, toda la flota que ves" },
    fleetGroup: { type: "string", description: "Solo una flota" },
    format: { type: "string", enum: ["json", "xlsx"], default: "json" },
    lang: { type: "string", enum: ["it", "es"], default: "it" },
    lat: { type: "number", description: "Solo para «passaggi»: latitud del punto" },
    lng: { type: "number", description: "Solo para «passaggi»: longitud del punto" },
    radius: { type: "number", description: "Solo para «passaggi»: distancia en metros que cuenta (30-2000)", default: 150 },
    place: { type: "string", description: "Solo para «passaggi»: cómo se llama el punto (dirección)" },
  },
} as const;

type Asked = { report: ReportTable; type: ReportType; from: string; to: string; lang: "it" | "es"; format: "json" | "xlsx" };

/** Reads what is asked and makes the report; answers the error itself (and returns null) when it cannot. */
async function reportFor(request: FastifyRequest, reply: FastifyReply): Promise<Asked | null> {
  const { type } = request.params as { type: string };
  if (!(REPORT_TYPES as readonly string[]).includes(type)) {
    await reply.code(404).send({ error: "Unknown report" });
    return null;
  }
  const parsed = querySchema.safeParse(request.query);
  if (!parsed.success) {
    await reply.code(400).send({ error: parsed.error.flatten() });
    return null;
  }
  const { from, vehicleId, fleetGroup, format, lang, lat, lng, radius, place } = parsed.data;
  // Nothing happens in the future: the period ends today at the latest.
  const today = romeDay(new Date());
  const to = parsed.data.to > today ? today : parsed.data.to;
  if (from > to) {
    await reply.code(400).send({ error: "The first day is after the last" });
    return null;
  }
  const limit = vehicleId ? MAX_VEHICLE_DAYS : MAX_FLEET_DAYS;
  if (daysIn(from, to) > limit) {
    await reply.code(400).send({ error: `The period is too long: ${limit} days at most${vehicleId ? "" : " for a whole fleet"}` });
    return null;
  }
  if (type === "passaggi" && (lat === undefined || lng === undefined)) {
    await reply.code(400).send({ error: "This report needs a point (lat, lng)" });
    return null;
  }
  const point = lat !== undefined && lng !== undefined ? { lat, lng, radiusMeters: radius, label: place } : undefined;
  const query = { from, to, vehicleId, language: lang, point };
  const everyone = await seesAllClients(request);
  // OneSystec asks for a vehicle of a client: the report is made on the client that owns it.
  const orgId = (vehicleId && (await owningClientOfVehicle(request, vehicleId))) || request.user.orgId;
  const report = await buildScopedReport(type as ReportType, { ...query, orgId, everyone, allowedArea: request.user.allowedArea, fleetGroup });
  return { report, type: type as ReportType, from, to, lang, format };
}

const fileName = (asked: Asked) => `onetrack-${asked.type}-${asked.from}_${asked.to}.xlsx`;
const italianDay = (value: string) => `${value.slice(8, 10)}/${value.slice(5, 7)}/${value.slice(0, 4)}`;

/** The fleet reports, as a table, as an Excel file, or sent to the person's own email. They look at the history. */
export async function reportsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("onRequest", requireAuth);
  app.addHook("preHandler", requireModule("historial"));

  const sentAt = new Map<string, number[]>();

  app.get("/reports/email-status", { schema: { tags: ["Reports"], summary: "Si se puede recibir un informe por correo, y a qué dirección", security: AUTH } }, async (request) => {
    // A read-only look at a client's account cannot send anything.
    const user = canEmailLoginCodes() && !request.user.viewAs && !request.user.gmnl ? await findUserById(request.user.userId) : undefined;
    return { available: !!user, to: user?.email ?? null };
  });

  app.get("/reports/schedules", { schema: { tags: ["Reports"], summary: "Los informes que llegan solos al correo de quien pregunta", security: AUTH } }, async (request) => {
    const user = canSchedule(request) ? await findUserById(request.user.userId) : undefined;
    return { available: !!user, to: user?.email ?? null, schedules: user ? await listSchedules(user.id) : [] };
  });

  app.put(
    "/reports/:type/schedule",
    { schema: { tags: ["Reports"], summary: "Activa o apaga el envío automático de un informe al propio correo", security: AUTH } },
    async (request, reply) => {
      const { type } = request.params as { type: string };
      if (!(SCHEDULABLE_TYPES as readonly string[]).includes(type)) return reply.code(404).send({ error: "This report cannot be sent by itself" });
      const parsed = scheduleSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
      if (!canSchedule(request)) return reply.code(403).send({ error: "Automatic reports are not available here" });
      const { frequency, fleetGroup, vehicleIds } = parsed.data;
      await setSchedule(request.user.userId, type as ReportType, frequency === "off" ? null : frequency, { fleetGroup, vehicleIds });
      return { type, frequency };
    },
  );

  app.get(
    "/reports/:type",
    { schema: { tags: ["Reports"], summary: "Informe de la flota como tabla o como Excel", security: AUTH, querystring: QUERY_DOC } },
    async (request, reply) => {
      const asked = await reportFor(request, reply);
      if (!asked) return reply;
      if (asked.format === "xlsx") {
        const file = await reportToXlsx(asked.report);
        return reply
          .header("Content-Type", XLSX_TYPE)
          .header("Content-Disposition", `attachment; filename="${fileName(asked)}"`)
          .header("Cache-Control", "no-store")
          .send(file);
      }
      return { report: asked.report };
    },
  );

  app.post(
    "/reports/:type/email",
    { schema: { tags: ["Reports"], summary: "Envía el informe en Excel al correo de quien lo pide (solo al suyo)", security: AUTH, querystring: QUERY_DOC } },
    async (request, reply) => {
      const user = canEmailLoginCodes() ? await findUserById(request.user.userId) : undefined;
      if (!user) return reply.code(503).send({ error: "Email is not set up" });
      const recent = (sentAt.get(user.id) ?? []).filter((at) => Date.now() - at < 3_600_000);
      if (recent.length >= EMAILS_PER_HOUR) return reply.code(429).send({ error: "Too many reports sent by email: try again later" });

      const asked = await reportFor(request, reply);
      if (!asked) return reply;
      sentAt.set(user.id, [...recent, Date.now()]);
      const sent = await sendReportEmail(
        user.email,
        {
          title: asked.report.title,
          period: `${italianDay(asked.from)} - ${italianDay(asked.to)}`,
          rows: asked.report.rows.length,
          filename: fileName(asked),
          content: await reportToXlsx(asked.report),
        },
        asked.lang,
      );
      if (!sent) return reply.code(502).send({ error: "The email could not be sent" });
      return { sentTo: user.email };
    },
  );
}
