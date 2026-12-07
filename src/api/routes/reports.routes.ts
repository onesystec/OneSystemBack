import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { romeDay } from "../../services/dailyKm.service.js";
import { buildReport, daysIn, MAX_FLEET_DAYS, MAX_VEHICLE_DAYS, REPORT_TYPES, type ReportType } from "../../services/reports.service.js";
import { reportToXlsx } from "../../services/reportsExcel.js";
import { owningClientOfVehicle, requireAuth, requireModule } from "../middlewares/auth.middleware.js";

const AUTH: Array<Record<string, string[]>> = [{ bearerAuth: [] }];
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => !Number.isNaN(new Date(`${value}T12:00:00Z`).getTime()), "not a day");
const querySchema = z.object({
  from: day,
  to: day,
  vehicleId: z.string().uuid().optional(),
  fleetGroup: z.string().max(50).optional(),
  format: z.enum(["json", "xlsx"]).default("json"),
  lang: z.enum(["it", "es"]).default("it"),
});

/** The fleet reports (daily use, kilometres, speeding, trips outside working hours), as a table or as an Excel file. They look at the history. */
export async function reportsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("onRequest", requireAuth);
  app.addHook("preHandler", requireModule("historial"));

  app.get(
    "/reports/:type",
    {
      schema: {
        tags: ["Reports"],
        summary: "Informe de la flota (uso diario, kilometraje, excesos de velocidad, viajes fuera de horario) como tabla o como Excel",
        security: AUTH,
        querystring: {
          type: "object",
          required: ["from", "to"],
          properties: {
            from: { type: "string", description: "Primer día, YYYY-MM-DD (hora de Italia)" },
            to: { type: "string", description: "Último día, YYYY-MM-DD (hora de Italia)" },
            vehicleId: { type: "string", format: "uuid", description: "Un solo vehículo; sin él, toda la flota que ves" },
            fleetGroup: { type: "string", description: "Solo una flota" },
            format: { type: "string", enum: ["json", "xlsx"], default: "json" },
            lang: { type: "string", enum: ["it", "es"], default: "it" },
          },
        },
      },
    },
    async (request, reply) => {
      const { type } = request.params as { type: string };
      if (!(REPORT_TYPES as readonly string[]).includes(type)) return reply.code(404).send({ error: "Unknown report" });
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
      const { from, vehicleId, fleetGroup, format, lang } = parsed.data;
      // Nothing happens in the future: the period ends today at the latest.
      const today = romeDay(new Date());
      const to = parsed.data.to > today ? today : parsed.data.to;
      if (from > to) return reply.code(400).send({ error: "The first day is after the last" });
      const days = daysIn(from, to);
      const limit = vehicleId ? MAX_VEHICLE_DAYS : MAX_FLEET_DAYS;
      if (days > limit) return reply.code(400).send({ error: `The period is too long: ${limit} days at most${vehicleId ? "" : " for a whole fleet"}` });

      // OneSystec asks for a vehicle of a client: the report is made on the client that owns it.
      const orgId = (vehicleId && (await owningClientOfVehicle(request, vehicleId))) || request.user.orgId;
      const report = await buildReport(type as ReportType, { orgId, allowedArea: request.user.allowedArea, from, to, vehicleId, fleetGroup, language: lang });

      if (format === "xlsx") {
        const file = await reportToXlsx(report);
        return reply
          .header("Content-Type", XLSX_TYPE)
          .header("Content-Disposition", `attachment; filename="onetrack-${type}-${from}_${to}.xlsx"`)
          .header("Cache-Control", "no-store")
          .send(file);
      }
      return { report };
    },
  );
}
