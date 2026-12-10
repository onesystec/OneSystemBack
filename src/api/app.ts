import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify from "fastify";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import "./types.js";
import { ACCESS_TOKEN_TTL } from "../services/userSession.service.js";
import { registerRealtimeGateway } from "../realtime/gateway.js";
import { apiKeysRoutes } from "./routes/apiKeys.routes.js";
import { authRoutes } from "./routes/auth.routes.js";
import { devicesRoutes } from "./routes/devices.routes.js";
import { driverVehiclesRoutes } from "./routes/driverVehicles.routes.js";
import { etaRoutes } from "./routes/eta.routes.js";
import { drivingStyleRoutes } from "./routes/drivingStyle.routes.js";
import { geofencesRoutes } from "./routes/geofences.routes.js";
import { positionsRoutes } from "./routes/positions.routes.js";
import { productsRoutes } from "./routes/products.routes.js";
import { publicApiRoutes } from "./routes/publicApi.routes.js";
import { settingsRoutes } from "./routes/settings.routes.js";
import { shareLinksRoutes } from "./routes/shareLinks.routes.js";
import { driverBeaconsRoutes } from "./routes/driverBeacons.routes.js";
import { vehicleDocumentsRoutes } from "./routes/vehicleDocuments.routes.js";
import { pushTokensRoutes } from "./routes/pushTokens.routes.js";
import { maintenanceRoutes } from "./routes/maintenance.routes.js";
import { simsRoutes } from "./routes/sims.routes.js";
import { fleetsRoutes } from "./routes/fleets.routes.js";
import { oauthRoutes } from "./routes/oauth.routes.js";
import { platformRoutes } from "./routes/platform.routes.js";
import { logPlatformAccess } from "../services/platform.service.js";
import { teamUsersRoutes } from "./routes/teamUsers.routes.js";
import { reportsRoutes } from "./routes/reports.routes.js";
import { roadSpeedRoutes } from "./routes/roadSpeed.routes.js";
import { roadSnapRoutes } from "./routes/roadSnap.routes.js";
import { speedCamerasRoutes } from "./routes/speedCameras.routes.js";
import { tollsRoutes } from "./routes/tolls.routes.js";
import { vehiclesRoutes } from "./routes/vehicles.routes.js";
import { cspReportRoutes } from "./routes/cspReport.routes.js";

export async function buildApp() {
const app = Fastify({ loggerInstance: logger });

  // The API only answers JSON to our own front-ends: no sniffing, no framing, no referrer leaks, HTTPS only.
  app.addHook("onSend", async (_request, reply) => {
    void reply.headers({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Strict-Transport-Security": "max-age=15552000; includeSubDomains",
    });
  });

  // Every change made while OneSystec manages a client's account is written down: who, where, what.
  app.addHook("onResponse", async (request, reply) => {
    const user = request.user as { userId?: string; orgId?: string; actingAs?: boolean } | undefined;
    if (!user?.actingAs || !user.userId || !user.orgId) return;
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS" || reply.statusCode >= 400) return;
    await logPlatformAccess(user.userId, user.orgId, "write", `${request.method} ${request.routeOptions?.url ?? request.url.split("?")[0]}`);
  });

  const corsOrigins = env.CORS_ORIGIN.split(",").map((origin) => origin.trim());
  // Without an explicit `methods` list, @fastify/cors falls back to a default that
  // excludes PATCH and DELETE — every edit/delete request from the browser (vehicles,
  // API keys, settings, geofences) was failing CORS preflight in production. PUT too: the
  // odometer calibration is a PUT and "Failed to fetch" was all the browser said.
  await app.register(cors, { origin: corsOrigins, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"] });

  await app.register(jwt, { secret: env.JWT_SECRET, sign: { expiresIn: ACCESS_TOKEN_TTL } });

  await app.register(swagger, {
    // The public /v1 API has its own document (/v1/docs); /docs is the app's internal API.
    transform: ({ schema, url }) => ({ schema: url.startsWith("/v1") ? { ...schema, hide: true } : schema, url }),
    openapi: {
      openapi: "3.0.0",
      info: {
        title: "OneTrack API",
        description:
          "API interna de la app OneTrack (sesión de usuario). Todos los datos quedan aislados por " +
          "organización. Para integrar otras apps usá la API pública de solo lectura: /v1/docs.",
        version: "1.0.0",
      },
      servers: [{ url: env.PUBLIC_API_URL, description: "API" }],
      tags: [
        { name: "Auth", description: "Registro, login y sesión" },
        { name: "API Keys", description: "Credenciales para integraciones de terceros" },
        { name: "Devices", description: "Dispositivos GPS (FMB204)" },
        { name: "Vehicles", description: "Vehículos de la flota" },
        { name: "Positions", description: "Posiciones e histórico de recorrido" },
        { name: "Settings", description: "Nombre de la organización, horario laboral y preferencias de alertas" },
        { name: "Geofences", description: "Geocercas circulares para alertas de entrada/salida" },
        { name: "Products", description: "Catálogo de productos OneTrack habilitados por organización" },
        { name: "Team", description: "Miembros de la organización: roles y qué cards puede ver cada uno" },
        { name: "SIMs", description: "Tarjetas SIM de los trackers (ICCID, número, NMU, PIN/PUK); solo owner/admin" },
        { name: "Tolls", description: "Pasos de los vehículos por peajes, detectados a partir de su recorrido" },
        { name: "Speed cameras", description: "Telecámaras de velocidad fijas en el recorrido de un vehículo" },
        { name: "Reports", description: "Informes de la flota (uso diario, kilometraje, excesos, fuera de horario) como tabla o Excel" },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
            description: "Token obtenido en /auth/login o /auth/register. Para la app web.",
          },
        },
      },
    },
  });
  // The internal API's interactive page only when asked for (INTERNAL_API_DOCS): it lists every internal endpoint.
  if (env.INTERNAL_API_DOCS) await app.register(swaggerUi, { routePrefix: "/docs" });

  await app.register(cspReportRoutes);
  await app.register(authRoutes);
  await app.register(apiKeysRoutes);
  await app.register(devicesRoutes);
  await app.register(vehiclesRoutes);
  await app.register(shareLinksRoutes);
  await app.register(positionsRoutes);
  await app.register(settingsRoutes);
  await app.register(geofencesRoutes);
  await app.register(productsRoutes);
  await app.register(teamUsersRoutes);
  await app.register(platformRoutes);
  await app.register(fleetsRoutes);
  await app.register(drivingStyleRoutes);
  await app.register(publicApiRoutes, { prefix: "/v1" });
  await app.register(tollsRoutes);
  await app.register(speedCamerasRoutes);
  await app.register(roadSnapRoutes);
  await app.register(roadSpeedRoutes);
  await app.register(reportsRoutes);
  await app.register(simsRoutes);
  await app.register(maintenanceRoutes);
  await app.register(vehicleDocumentsRoutes);
  await app.register(driverBeaconsRoutes);
  await app.register(pushTokensRoutes);
  await app.register(driverVehiclesRoutes);
  await app.register(etaRoutes);
  await app.register(oauthRoutes);
  await app.register(registerRealtimeGateway);

  app.get("/health", async () => ({ status: "ok" }));

  return app;
}
