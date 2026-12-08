import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { createShareLink, findOpenShare, listShareLinks, liveShareOf, revokeShareLink, SHARE_HOURS, TooManyLinksError } from "../../services/shareLink.service.js";
import { getVehicleForOrg } from "../../services/vehicle.service.js";
import { requireAuth, requireModule, requireRole } from "../middlewares/auth.middleware.js";
import { FixedWindowLimiter } from "../middlewares/rateLimit.js";

const AUTH: Array<Record<string, string[]>> = [{ bearerAuth: [] }];

const vehicleParams = z.object({ id: z.string().uuid() });
const linkParams = z.object({ id: z.string().uuid(), linkId: z.string().uuid() });
const createBody = z.object({ hours: z.number().refine((value) => (SHARE_HOURS as readonly number[]).includes(value), "Duración no válida") });
const liveBody = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

/** Showing a vehicle to somebody outside the account is a decision of whoever runs it, not of a read-only user. */
const MAY_SHARE = [requireRole("owner", "admin", "manager"), requireModule("mapa")];

/** Per link, so that one passed around widely cannot hammer the database (each open page asks every ten seconds). */
const liveLimiter = new FixedWindowLimiter(120, 60_000);

export async function shareLinksRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/vehicles/:id/share-links",
    { onRequest: requireAuth, preHandler: MAY_SHARE, schema: { tags: ["Vehicles"], summary: "Enlaces de seguimiento abiertos de un vehículo", security: AUTH } },
    async (request, reply) => {
      const params = vehicleParams.safeParse(request.params);
      if (!params.success) return reply.code(400).send({ error: "Invalid vehicle id" });
      const vehicle = await getVehicleForOrg(request.user.orgId, params.data.id, request.user.allowedArea);
      if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
      return listShareLinks(request.user.orgId, vehicle.id);
    },
  );

  app.post(
    "/vehicles/:id/share-links",
    {
      onRequest: requireAuth,
      preHandler: MAY_SHARE,
      schema: { tags: ["Vehicles"], summary: "Crear un enlace para seguir un vehículo sin cuenta", security: AUTH, body: zodToJsonSchema(createBody) },
    },
    async (request, reply) => {
      const params = vehicleParams.safeParse(request.params);
      const body = createBody.safeParse(request.body);
      if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid request" });
      const vehicle = await getVehicleForOrg(request.user.orgId, params.data.id, request.user.allowedArea);
      if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
      try {
        return reply.code(201).send(await createShareLink({ orgId: request.user.orgId, vehicleId: vehicle.id, userId: request.user.userId, hours: body.data.hours }));
      } catch (err) {
        if (err instanceof TooManyLinksError) return reply.code(409).send({ error: "too_many_links" });
        throw err;
      }
    },
  );

  app.delete(
    "/vehicles/:id/share-links/:linkId",
    { onRequest: requireAuth, preHandler: MAY_SHARE, schema: { tags: ["Vehicles"], summary: "Anular un enlace de seguimiento", security: AUTH } },
    async (request, reply) => {
      const params = linkParams.safeParse(request.params);
      if (!params.success) return reply.code(400).send({ error: "Invalid id" });
      const vehicle = await getVehicleForOrg(request.user.orgId, params.data.id, request.user.allowedArea);
      if (!vehicle || !(await revokeShareLink(request.user.orgId, vehicle.id, params.data.linkId))) return reply.code(404).send({ error: "Not found" });
      return reply.code(204).send();
    },
  );

  // No sign-in: the secret is the permission. It travels in the body, so it never appears in an address or in the server's log.
  app.post("/live-share", { schema: { tags: ["Vehicles"], summary: "Posición actual del vehículo de un enlace de seguimiento" } }, async (request, reply) => {
    void reply.header("Cache-Control", "no-store");
    const body = liveBody.safeParse(request.body);
    const share = body.success ? await findOpenShare(body.data.token) : undefined;
    if (!share) return reply.code(404).send({ error: "not_found" });
    const limit = liveLimiter.hit(share.id);
    if (!limit.allowed) return reply.code(429).header("Retry-After", limit.retryAfterSec).send({ error: "rate_limited" });
    return liveShareOf(share);
  });
}
