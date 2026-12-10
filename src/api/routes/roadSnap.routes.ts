import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getPositionHistory } from "../../services/position.service.js";
import { snapRoute } from "../../services/roadSnap.service.js";
import { getVehicleForOrg } from "../../services/vehicle.service.js";
import { getVehicleDeviceWindows } from "../../services/vehicleAssignment.service.js";
import { requireAuth, requireModule } from "../middlewares/auth.middleware.js";

const routeQuerySchema = z.object({
  from: z.coerce.date(),
  to: z.coerce.date().optional(),
});

export async function roadSnapRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("onRequest", requireAuth);
  app.addHook("preHandler", requireModule("historial"));

  // A route of Storico drawn on the streets (Storico asks for one day, or one trip, at a time: a day's answer is kept for good). Only Storico calls this: see services/roadSnap.service.ts
  // for why, and for what happens past the monthly cap (it answers snapped:false and the map keeps its straight lines).
  app.get(
    "/vehicles/:id/snapped-route",
    {
      schema: {
        tags: ["History"],
        summary: "Recorrido de un vehículo ajustado a las calles (Google Roads API), solo para Storico",
        security: [{ bearerAuth: [] }],
        querystring: {
          type: "object",
          required: ["from"],
          properties: {
            from: { type: "string", format: "date-time" },
            to: { type: "string", format: "date-time" },
          },
        },
      },
    },
    async (request, reply) => {
      const id = z.string().uuid().safeParse((request.params as { id: string }).id);
      const parsed = routeQuerySchema.safeParse(request.query);
      if (!id.success || !parsed.success) return reply.code(400).send({ error: "Invalid vehicle or range" });
      const vehicle = await getVehicleForOrg(request.user.orgId, id.data, request.user.allowedArea);
      if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
      const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
      if (windows.length === 0) return { snapped: false, reason: "no-data" };

      const history = await getPositionHistory({ windows, from: parsed.data.from, to: parsed.data.to, maxPoints: 5000 });
      const points = history.map((p) => ({ lat: p.lat, lng: p.lng, ts: p.ts }));
      return snapRoute(points, `${vehicle.id}|${parsed.data.from.getTime()}|${parsed.data.to?.getTime() ?? ""}`);
    },
  );
}
