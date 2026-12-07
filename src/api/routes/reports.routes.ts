import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { findUserById } from "../../services/auth.service.js";
import { romeDay } from "../../services/dailyKm.service.js";
import { canEmailLoginCodes, sendReportEmail } from "../../services/email.service.js";
import { buildReport, daysIn, MAX_FLEET_DAYS, MAX_VEHICLE_DAYS, mergeReports, REPORT_TYPES, type ReportTable, type ReportType } from "../../services/reports.service.js";
import { reportToXlsx } from "../../services/reportsExcel.js";
import { listOrgsWithVehicles } from "../../services/vehicle.service.js";
import { owningClientOfVehicle, requireAuth, requireModule, seesAllClients } from "../middlewares/auth.middleware.js";

const AUTH: Array<Record<string, string[]>> = [{ bearerAuth: [] }];
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
/** Reports a person may have emailed to themselves in an hour. */
const EMAILS_PER_HOUR = 10;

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
  const build = (orgId: string, group: string | undefined) => buildReport(type as ReportType, { ...query, orgId, allowedArea: request.user.allowedArea, fleetGroup: group });

  let report: ReportTable;
  const everyone = await seesAllClients(request);
  if (everyone && !vehicleId) {
    // OneSystec's overview lists every client's vehicles under the client's name: its "fleet" filter picks one client.
    const clients = (await listOrgsWithVehicles()).filter((org) => !fleetGroup || org.name === fleetGroup);
    const parts: Array<{ client: string; report: ReportTable }> = [];
    // One client at a time: each report already reads several vehicles at once.
    for (const org of clients) parts.push({ client: org.name, report: await build(org.id, undefined) });
    report = parts.length ? mergeReports(parts, lang) : await build(request.user.orgId, fleetGroup);
  } else {
    // OneSystec asks for a vehicle of a client: the report is made on the client that owns it.
    const orgId = (vehicleId && (await owningClientOfVehicle(request, vehicleId))) || request.user.orgId;
    report = await build(orgId, everyone ? undefined : fleetGroup);
  }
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
