import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getPositionHistory } from "../../services/position.service.js";
import { speedCameraHitsOfRoute } from "../../services/speedCameraDetection.service.js";
import { getVehicleForOrg } from "../../services/vehicle.service.js";
import { getVehicleDeviceWindows } from "../../services/vehicleAssignment.service.js";
import { requireAuth, requireModule } from "../middlewares/auth.middleware.js";

const routeQuerySchema = z.object({
  from: z.coerce.date(),
  to: z.coerce.date().optional(),
});

export async function speedCamerasRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("onRequest", requireAuth);
  app.addHook("preHandler", requireModule("historial"));

  // The speed cameras of one route (what Storico shows), found from the vehicle's own positions in the range. A /vehicles/:id route so
  // that, for OneSystec's people, it is carried out on the client that owns the vehicle (see scopeToOwningClient).
  app.get(
    "/vehicles/:id/speed-cameras",
    {
      schema: {
        tags: ["Speed cameras"],
        summary: "Telecámaras de velocidad fijas por las que pasó un vehículo en un rango, calculadas de su recorrido",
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
      if (windows.length === 0) return [];

      const history = await getPositionHistory({ windows, from: parsed.data.from, to: parsed.data.to, limit: 5000 });
      const hits = await speedCameraHitsOfRoute(history.map((p) => ({ lat: p.lat, lng: p.lng, ts: p.ts })));
      return hits.map((hit) => ({
        id: `${hit.camera.id}:${hit.ts.getTime()}`,
        ts: hit.ts,
        cameraId: hit.camera.id,
        lat: hit.camera.lat,
        lng: hit.camera.lng,
        maxspeed: hit.camera.maxspeed,
        name: hit.camera.name,
      }));
    },
  );
}
