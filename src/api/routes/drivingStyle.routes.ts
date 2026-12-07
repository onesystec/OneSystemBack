import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  DEFAULT_SPEED_LIMIT_KMH,
  DRIVING_RULES,
  getDrivingStyle,
  getVehicleIncidents,
  getVehicleTrend,
} from "../../services/drivingStyle.service.js";
import { getUserModules } from "../../services/userModules.service.js";
import { getVehicleDeviceWindows } from "../../services/vehicleAssignment.service.js";
import { getVehicleForOrg, listOrgIdsWithVehicles } from "../../services/vehicle.service.js";
import { requireAuth, requireModule, seesAllClients } from "../middlewares/auth.middleware.js";

/** Feeds the app's Conducción page. Same calculation as the public /v1 API (one
 * implementation), but behind the user's login so the área restriction applies. */

const AUTH: Array<Record<string, string[]>> = [{ bearerAuth: [] }];

const MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;

const query = z.object({
  days: z.coerce.number().int().min(1).max(31).default(7),
  // Start of the window (e.g. "since midnight" for the Cockpit); overrides `days`.
  from: z.coerce
    .date()
    .refine((d) => Date.now() - d.getTime() <= MAX_WINDOW_MS && d.getTime() <= Date.now(), "from must be within the last 31 days")
    .optional(),
  speedLimit: z.coerce.number().min(10).max(300).default(DEFAULT_SPEED_LIMIT_KMH),
});

const queryDoc = {
  type: "object",
  properties: {
    days: { type: "integer", minimum: 1, maximum: 31, default: 7 },
    from: { type: "string", format: "date-time", description: "Inicio de la ventana (hasta 31 días atrás); reemplaza a `days`" },
    speedLimit: { type: "number", minimum: 10, maximum: 300, default: DEFAULT_SPEED_LIMIT_KMH },
  },
} as const;

export async function drivingStyleRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("onRequest", requireAuth);
  app.addHook("preHandler", requireModule("conduccion", "cockpit"));

  app.get(
    "/driving-style",
    {
      schema: {
        tags: ["Driving"],
        summary: "Puntajes de estilo de conducción de la flota que ves (por área)",
        security: AUTH,
        querystring: queryDoc,
      },
    },
    async (request, reply) => {
      const parsed = query.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

      // The tolls are of the Peajes section: only said to those who have it.
      const includeTolls = !request.apiKeyId && (await getUserModules(request.user.userId)).includes("peajes");
      const fleetOf = (orgId: string) =>
        getDrivingStyle({
          orgId,
          allowedArea: request.user.allowedArea,
          days: parsed.data.days,
          from: parsed.data.from,
          speedLimitKmh: parsed.data.speedLimit,
          useVehicleLimits: true,
          preferVelocity: true,
          useRoadLimits: true,
          includeTolls,
        });

      // OneSystec's own organization holds none of the clients' vehicles: its fleet is every client's, as on its map.
      if (await seesAllClients(request)) {
        const orgIds = await listOrgIdsWithVehicles();
        const results = await Promise.all((orgIds.length > 0 ? orgIds : [request.user.orgId]).map(fleetOf));
        return { ...results[0]!, vehicles: results.flatMap((r) => r.vehicles), rules: DRIVING_RULES };
      }
      return { ...(await fleetOf(request.user.orgId)), rules: DRIVING_RULES };
    },
  );

  // One vehicle's own numbers. A /vehicles/:id route, so for OneSystec's people it is carried out on the client that owns the vehicle (the
  // fleet-wide /driving-style is about the caller's own organization, which for OneSystec has none of the clients' vehicles).
  app.get(
    "/vehicles/:id/driving-style",
    {
      schema: {
        tags: ["Driving"],
        summary: "Puntajes de estilo de conducción de un vehículo",
        security: AUTH,
        querystring: queryDoc,
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = query.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
      const vehicle = await getVehicleForOrg(request.user.orgId, id, request.user.allowedArea);
      if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });

      const result = await getDrivingStyle({
        orgId: request.user.orgId,
        allowedArea: request.user.allowedArea,
        vehicleId: vehicle.id,
        days: parsed.data.days,
        from: parsed.data.from,
        speedLimitKmh: parsed.data.speedLimit,
        useVehicleLimits: true,
        preferVelocity: true,
        useRoadLimits: true,
        includeTolls: !request.apiKeyId && (await getUserModules(request.user.userId)).includes("peajes"),
      });
      return { ...result, rules: DRIVING_RULES };
    },
  );

  app.get(
    "/vehicles/:id/driving-style/trend",
    {
      schema: {
        tags: ["Driving"],
        summary: "Cómo fue el puntaje de un vehículo día por día",
        security: AUTH,
        querystring: queryDoc,
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = query.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
      const vehicle = await getVehicleForOrg(request.user.orgId, id, request.user.allowedArea);
      if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
      return { days: await getVehicleTrend(vehicle, parsed.data.days, parsed.data.speedLimit) };
    },
  );

  app.get(
    "/vehicles/:id/driving-style/incidents",
    {
      schema: {
        tags: ["Driving"],
        summary: "Dónde y cuándo ocurrió cada incidente de un vehículo (los 500 más recientes)",
        security: AUTH,
        querystring: queryDoc,
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = query.safeParse(request.query);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

      const vehicle = await getVehicleForOrg(request.user.orgId, id, request.user.allowedArea);
      if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
      // Every device the vehicle carried, while it was on it: a change of device does not hide the days before it.
      const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
      if (windows.length === 0) return { incidents: [] };

      return { incidents: await getVehicleIncidents(windows, parsed.data.days, vehicle.speedLimitKmh ?? parsed.data.speedLimit, vehicle.id) };
    },
  );
}
