import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { createBeacon, deleteBeacon, DriverBeaconError, listRegisteredBeacons } from "../../services/driverBeacon.service.js";
import { createVehicle, deviceInOrg } from "../../services/vehicle.service.js";
import { findUserById } from "../../services/auth.service.js";
import { disableTotp } from "../../services/mfa.service.js";
import { logoSchema, logoTagSchema } from "../../services/orgLogo.js";
import { revokeAllUserSessions } from "../../services/userSession.service.js";
import { revokeAllTrustedDevices } from "../../services/trustedDevice.service.js";
import { AssignDeviceError, assignDeviceToVehicle, createClientOrganization, getOrganizationBrief, listPlatformAccess, logPlatformAccess, getOrganizationDetail, getPlatformFleet, listOrganizations, setOrganizationLogo, setOrganizationSections, setOrganizationTolls, setUserLogo } from "../../services/platform.service.js";
import { requireAuth, requirePlatform } from "../middlewares/auth.middleware.js";
import { isUniqueViolation } from "../pgError.js";

const AUTH: Array<Record<string, string[]>> = [{ bearerAuth: [] }];
const PLATFORM = { onRequest: requireAuth, preHandler: requirePlatform };

const createClientSchema = z.object({
  orgName: z.string().min(2).max(200),
  email: z.string().email(),
  password: z.string().min(8).max(100),
  logo: logoSchema.optional(),
});

/** Cross-client administration. Only OneSystec's own organization gets past `requirePlatform`; clients never see these. */
export async function platformRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/platform/organizations",
    { ...PLATFORM, schema: { tags: ["Platform"], summary: "Todas las organizaciones (solo OneSystec)", security: AUTH } },
    async () => listOrganizations(),
  );

  // OneSystec's own map: every device of every client, with its latest position.
  app.get(
    "/platform/fleet",
    { ...PLATFORM, schema: { tags: ["Platform"], summary: "Todos los vehículos y dispositivos de todos los clientes, con su última posición (solo OneSystec)", security: AUTH } },
    async (request, reply) => {
      // A read-only look at one client is that client's account, not OneSystec's overview.
      if (request.user.viewAs) return reply.code(403).send({ error: "Forbidden" });
      return getPlatformFleet();
    },
  );

  app.get<{ Params: { id: string } }>(
    "/platform/organizations/:id",
    { ...PLATFORM, schema: { tags: ["Platform"], summary: "Detalle de una organización (solo OneSystec)", security: AUTH } },
    async (request, reply) => {
      const parsed = z.string().uuid().safeParse(request.params.id);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid id" });
      const detail = await getOrganizationDetail(parsed.data);
      if (!detail) return reply.code(404).send({ error: "Organization not found" });
      return detail;
    },
  );

  // OneSystec decides which device each vehicle of a client has (the client never assigns devices).
  app.patch<{ Params: { id: string; vehicleId: string } }>(
    "/platform/organizations/:id/vehicles/:vehicleId/device",
    { ...PLATFORM, schema: { tags: ["Platform"], summary: "Asignar (o quitar con null) el dispositivo de un vehículo de un cliente (solo OneSystec)", security: AUTH } },
    async (request, reply) => {
      const params = z.object({ id: z.string().uuid(), vehicleId: z.string().uuid() }).safeParse(request.params);
      const body = z.object({ deviceId: z.string().uuid().nullable() }).safeParse(request.body);
      if (!params.success || !body.success) return reply.code(400).send({ error: "Invalid request" });
      if (request.user.viewAs) return reply.code(403).send({ error: "Estás viendo la cuenta de un cliente: es solo lectura" });
      try {
        return await assignDeviceToVehicle(params.data.id, params.data.vehicleId, body.data.deviceId);
      } catch (err) {
        if (err instanceof AssignDeviceError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  // OneSystec registers a vehicle straight in a client's account (and may give it a device of that client at once).
  const vehicleBody = z.object({
    name: z.string().trim().min(1).max(100),
    plate: z.string().trim().max(20).optional(),
    fleetGroup: z.string().trim().max(50).nullable().optional(),
    deviceId: z.string().uuid().optional(),
  });
  app.post<{ Params: { id: string } }>(
    "/platform/organizations/:id/vehicles",
    { ...PLATFORM, schema: { tags: ["Platform"], summary: "Crear un vehículo en la cuenta de un cliente (solo OneSystec)", security: AUTH } },
    async (request, reply) => {
      const id = z.string().uuid().safeParse(request.params.id);
      const body = vehicleBody.safeParse(request.body);
      if (!id.success) return reply.code(400).send({ error: "Invalid id" });
      if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
      if (request.user.viewAs) return reply.code(403).send({ error: "Estás viendo la cuenta de un cliente: es solo lectura" });
      if (!(await getOrganizationBrief(id.data))) return reply.code(404).send({ error: "Organization not found" });
      if (body.data.deviceId && !(await deviceInOrg(id.data, body.data.deviceId))) {
        return reply.code(400).send({ error: "Ese dispositivo no es de este cliente: entrégaselo primero" });
      }
      const vehicle = await createVehicle({ ...body.data, plate: body.data.plate || undefined, orgId: id.data });
      return reply.code(201).send(vehicle);
    },
  );

  // The EYE Beacons of a client: OneSystec hands them out (by the MAC on the label) and takes them back.
  const beaconParams = z.object({ id: z.string().uuid(), beaconId: z.string().uuid() });
  const beaconBody = z.object({ mac: z.string().trim().min(12).max(17), driverName: z.string().trim().min(1).max(100) });

  app.get<{ Params: { id: string } }>(
    "/platform/organizations/:id/driver-beacons",
    { ...PLATFORM, schema: { tags: ["Platform"], summary: "Los EYE Beacon asignados a un cliente (solo OneSystec)", security: AUTH } },
    async (request, reply) => {
      const id = z.string().uuid().safeParse(request.params.id);
      if (!id.success) return reply.code(400).send({ error: "Invalid id" });
      return listRegisteredBeacons(id.data);
    },
  );

  app.post<{ Params: { id: string } }>(
    "/platform/organizations/:id/driver-beacons",
    { ...PLATFORM, schema: { tags: ["Platform"], summary: "Asignar un EYE Beacon a un cliente por su MAC (solo OneSystec)", security: AUTH } },
    async (request, reply) => {
      const id = z.string().uuid().safeParse(request.params.id);
      const body = beaconBody.safeParse(request.body);
      if (!id.success) return reply.code(400).send({ error: "Invalid id" });
      if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
      if (request.user.viewAs) return reply.code(403).send({ error: "Estás viendo la cuenta de un cliente: es solo lectura" });
      if (!(await getOrganizationBrief(id.data))) return reply.code(404).send({ error: "Organization not found" });
      try {
        return reply.code(201).send(await createBeacon(id.data, body.data));
      } catch (err) {
        if (err instanceof DriverBeaconError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.delete<{ Params: { id: string; beaconId: string } }>(
    "/platform/organizations/:id/driver-beacons/:beaconId",
    { ...PLATFORM, schema: { tags: ["Platform"], summary: "Quitar un EYE Beacon a un cliente (solo OneSystec)", security: AUTH } },
    async (request, reply) => {
      const params = beaconParams.safeParse(request.params);
      if (!params.success) return reply.code(400).send({ error: "Invalid id" });
      if (request.user.viewAs) return reply.code(403).send({ error: "Estás viendo la cuenta de un cliente: es solo lectura" });
      try {
        await deleteBeacon(params.data.id, params.data.beaconId);
        return reply.code(204).send();
      } catch (err) {
        if (err instanceof DriverBeaconError) return reply.code(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  // "See the client's map in one click": a short-lived token that carries the client's organization but only lets OneSystec read.
  // "Manage the client's account": the same, but everything can be changed (each change is logged), for helping a client or setting it up.
  for (const mode of ["view", "manage"] as const) {
    app.post<{ Params: { id: string } }>(
      `/platform/organizations/:id/${mode}`,
      {
        ...PLATFORM,
        schema: {
          tags: ["Platform"],
          summary:
            mode === "view"
              ? "Token de solo lectura para ver la cuenta de un cliente (solo OneSystec)"
              : "Token para gestionar la cuenta de un cliente, con permiso de escritura y registro de cada cambio (solo OneSystec)",
          security: AUTH,
        },
      },
      async (request, reply) => {
        const parsed = z.string().uuid().safeParse(request.params.id);
        if (!parsed.success) return reply.code(400).send({ error: "Invalid id" });
        // One cannot open a client's account from inside another one: the way in is OneSystec's own session.
        if (request.user.viewAs || request.user.actingAs) return reply.code(403).send({ error: "Forbidden" });
        const org = await getOrganizationBrief(parsed.data);
        if (!org) return reply.code(404).send({ error: "Organization not found" });
        await logPlatformAccess(request.user.userId, org.id, mode);
        const token = app.jwt.sign(
          { userId: request.user.userId, orgId: org.id, role: "admin", allowedArea: null, ...(mode === "view" ? { viewAs: true } : { actingAs: true }) },
          { expiresIn: "2h" },
        );
        return { token, orgId: org.id, orgName: org.name };
      },
    );
  }

  // Who of OneSystec went into this client's account, and what they changed there.
  app.get<{ Params: { id: string } }>(
    "/platform/organizations/:id/access-log",
    { ...PLATFORM, schema: { tags: ["Platform"], summary: "Registro de accesos de OneSystec a la cuenta de un cliente (solo OneSystec)", security: AUTH } },
    async (request, reply) => {
      const parsed = z.string().uuid().safeParse(request.params.id);
      if (!parsed.success) return reply.code(400).send({ error: "Invalid id" });
      return listPlatformAccess(parsed.data);
    },
  );

  // What a client may have: OneSystec decides its OneTrack sections and administration pages.
  app.patch<{ Params: { id: string } }>(
    "/platform/organizations/:id/sections",
    {
      ...PLATFORM,
      schema: { tags: ["Platform"], summary: "Fijar las secciones que un cliente puede tener; null quita el límite (solo OneSystec)", security: AUTH },
    },
    async (request, reply) => {
      const id = z.string().uuid().safeParse(request.params.id);
      const body = z.object({ sections: z.array(z.string().max(30)).max(40).nullable() }).safeParse(request.body);
      if (!id.success) return reply.code(400).send({ error: "Invalid id" });
      if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
      const updated = await setOrganizationSections(id.data, body.data.sections);
      if (!updated) return reply.code(404).send({ error: "Organization not found" });
      return updated;
    },
  );

  // Peajes for a client and its whole team in one switch.
  app.put<{ Params: { id: string } }>(
    "/platform/organizations/:id/tolls",
    {
      ...PLATFORM,
      schema: { tags: ["Platform"], summary: "Activar o quitar Peajes para un cliente y todo su equipo (solo OneSystec)", security: AUTH },
    },
    async (request, reply) => {
      const id = z.string().uuid().safeParse(request.params.id);
      const body = z.object({ enabled: z.boolean() }).safeParse(request.body);
      if (!id.success) return reply.code(400).send({ error: "Invalid id" });
      if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
      const updated = await setOrganizationTolls(id.data, body.data.enabled);
      if (!updated) return reply.code(404).send({ error: "Organization not found" });
      await logPlatformAccess(request.user.userId, id.data, "write", `peajes ${body.data.enabled ? "on" : "off"}`);
      return updated;
    },
  );

  // The company logo of a client.
  app.patch<{ Params: { id: string } }>(
    "/platform/organizations/:id/logo",
    {
      ...PLATFORM,
      schema: { tags: ["Platform"], summary: "Poner o quitar el logo de la empresa de un cliente (solo OneSystec)", security: AUTH },
    },
    async (request, reply) => {
      const id = z.string().uuid().safeParse(request.params.id);
      const body = z.object({ logo: logoSchema.nullable(), tag: logoTagSchema.nullable().optional() }).safeParse(request.body);
      if (!id.success) return reply.code(400).send({ error: "Invalid id" });
      if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
      const updated = await setOrganizationLogo(id.data, body.data.logo, body.data.logo === null ? null : (body.data.tag ?? null));
      if (!updated) return reply.code(404).send({ error: "Organization not found" });
      return updated;
    },
  );

  // The photo (logo) of a client's user, e.g. the account holder of a client: OneSystec sets it for them.
  app.patch<{ Params: { userId: string } }>(
    "/platform/users/:userId/logo",
    {
      ...PLATFORM,
      schema: { tags: ["Platform"], summary: "Poner o quitar la foto de un usuario de un cliente (solo OneSystec)", security: AUTH },
    },
    async (request, reply) => {
      const id = z.string().uuid().safeParse(request.params.userId);
      const body = z.object({ logo: logoSchema.nullable(), tag: logoTagSchema.nullable().optional() }).safeParse(request.body);
      if (!id.success) return reply.code(400).send({ error: "Invalid id" });
      if (!body.success) return reply.code(400).send({ error: body.error.flatten() });
      const updated = await setUserLogo(id.data, body.data.logo, body.data.logo === null ? null : (body.data.tag ?? null));
      if (!updated) return reply.code(404).send({ error: "User not found" });
      return updated;
    },
  );

  // A person who lost their phone (and their recovery codes): OneSystec removes the authenticator and signs them out everywhere;
  // at the next sign-in they set a new one up (an owner or admin is made to).
  app.post<{ Params: { userId: string } }>(
    "/platform/users/:userId/totp/reset",
    {
      ...PLATFORM,
      schema: { tags: ["Platform"], summary: "Quitar el autenticador de un usuario de un cliente (solo OneSystec)", security: AUTH },
    },
    async (request, reply) => {
      const id = z.string().uuid().safeParse(request.params.userId);
      if (!id.success) return reply.code(400).send({ error: "Invalid id" });
      if (!(await findUserById(id.data))) return reply.code(404).send({ error: "User not found" });
      await disableTotp(id.data);
      await revokeAllUserSessions(id.data);
      await revokeAllTrustedDevices(id.data);
      return reply.code(204).send();
    },
  );

  app.post(
    "/platform/organizations",
    {
      ...PLATFORM,
      schema: {
        tags: ["Platform"],
        summary: "Dar de alta un cliente nuevo con su primer usuario (solo OneSystec)",
        security: AUTH,
        body: zodToJsonSchema(createClientSchema),
      },
    },
    async (request, reply) => {
      const parsed = createClientSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
      try {
        const { orgId, user } = await createClientOrganization(parsed.data);
        return reply.code(201).send({ orgId, userId: user.id });
      } catch (err) {
        if (isUniqueViolation(err)) {
          return reply.code(409).send({ error: "Email already registered" });
        }
        throw err;
      }
    },
  );
}
