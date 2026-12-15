import swagger from "@fastify/swagger";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../../config/env.js";
import { db } from "../../db/client.js";
import { speedCameras, tollPlazas } from "../../db/schema/index.js";
import { getApiKey } from "../../services/apiKey.service.js";
import { sanitizeApiKeyScopes } from "../../services/apiKeyScopes.js";
import { DEFAULT_SPEED_LIMIT_KMH, DRIVING_RULES, getDrivingStyle, getIncidentsBetween, MAX_INCIDENTS } from "../../services/drivingStyle.service.js";
import { MAX_WINDOW_DAYS, resolveDrivingWindow } from "../../services/drivingWindow.js";
import { getDeviceEvents, getPositionHistory } from "../../services/position.service.js";
import { getVehicleDeviceWindows } from "../../services/vehicleAssignment.service.js";
import { listPublicVehicles, toPublicEvent, toPublicPosition } from "../../services/publicVehicle.service.js";
import { getCameraFines } from "../../services/speedCameraFines.service.js";
import { getVehicleForOrg, listVehiclesForOrg } from "../../services/vehicle.service.js";
import type { Vehicle } from "../../db/schema/index.js";
import { requireApiKey } from "../middlewares/auth.middleware.js";
import { rateLimitApiKey } from "../middlewares/rateLimit.js";

/**
 * The public, READ-ONLY API that other apps integrate against (Authorization: Bearer
 * <API key>). Only GET routes are registered here, and API keys are additionally refused
 * on every non-GET request at the auth layer — so no integration can ever write vehicle data.
 */

const DOC_SECURITY = [{ apiKeyAuth: [] }];

const positionSchema = {
  type: "object",
  properties: {
    ts: { type: "string", format: "date-time" },
    lat: { type: "number" },
    lng: { type: "number" },
    speed: { type: "number", description: "km/h" },
    angle: { type: "number", description: "Heading in degrees (0-360)" },
    altitude: { type: "number", description: "meters" },
    satellites: { type: "number", nullable: true },
    ignition: { type: "boolean", nullable: true, description: "null if the source doesn't report it" },
    ioData: { type: "object", additionalProperties: true, description: "Raw device IO elements (AVL ID -> value)" },
  },
} as const;

const vehicleSchema = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
    name: { type: "string" },
    plate: { type: "string", nullable: true },
    fleetGroup: { type: "string", nullable: true },
    lastPosition: { ...positionSchema, nullable: true },
  },
} as const;

const nullableInt = { type: "integer", nullable: true } as const;
const nullableNumber = { type: "number", nullable: true } as const;

const scoresSchema = {
  type: "object",
  nullable: true,
  description: "1-100 (100 = sin incidentes). null si no hay datos suficientes (ver `quality`).",
  properties: {
    overall: { type: "number" },
    harshBraking: nullableNumber,
    harshAcceleration: nullableNumber,
    harshCornering: nullableNumber,
    speeding: { type: "number" },
    grade: { type: "string", enum: ["A+", "A", "B", "C", "D"] },
  },
} as const;

const vehicleStyleProperties = {
  vehicleId: { type: "string", format: "uuid" },
  name: { type: "string" },
  plate: { type: "string", nullable: true },
  fleetGroup: { type: "string", nullable: true },
  samples: { type: "integer", description: "Reportes GPS analizados. 0 = sin datos (no significa manejo perfecto)." },
  distanceKm: { type: "number", description: "Distancia recorrida en el periodo" },
  drivingHours: { type: "number", description: "Horas en movimiento" },
  trips: { type: "integer" },
  quality: {
    type: "string",
    enum: ["full", "speeding_only", "insufficient_data", "no_data"],
    description:
      "full: todos los puntajes. speeding_only: el dispositivo reporta muy espaciado para detectar frenadas/aceleraciones/giros bruscos, solo se puntúa la velocidad. " +
      "insufficient_data: menos de 20 km en el periodo. no_data: sin reportes.",
  },
  scores: scoresSchema,
  incidents: {
    type: "object",
    description: "Cantidad de incidentes. null en las categorías que no se pueden detectar.",
    properties: {
      harshBraking: nullableInt,
      harshAcceleration: nullableInt,
      harshCornering: nullableInt,
      speeding: { type: "integer" },
    },
  },
  incidentsPer100Km: {
    type: "object",
    nullable: true,
    description: "Incidentes por cada 100 km recorridos: es la base de los puntajes.",
    properties: {
      harshBraking: nullableNumber,
      harshAcceleration: nullableNumber,
      harshCornering: nullableNumber,
      speeding: { type: "number" },
    },
  },
} as const;

const vehicleStyleSchema = { type: "object", properties: vehicleStyleProperties } as const;

const rulesSchema = {
  type: "object",
  description: "Reglas con las que se calculó (umbrales físicos y escala de puntos).",
  properties: {
    harshBrakingMs2: { type: "number" },
    harshAccelerationMs2: { type: "number" },
    harshCorneringMs2: { type: "number" },
    speedingMinSeconds: { type: "number" },
    pointsPerIncidentPer100Km: { type: "number" },
    minDistanceKm: { type: "number" },
  },
} as const;

const periodProperties = {
  days: { type: "integer", nullable: true, description: "Días pedidos con `days`; null si se pidió un tramo exacto con `from`/`to`" },
  speedLimitKmh: { type: "number" },
  from: { type: "string", format: "date-time" },
  to: { type: "string", format: "date-time" },
} as const;

const errorSchema = { type: "object", additionalProperties: true } as const;
const ERRORS = { 400: errorSchema, 404: errorSchema } as const;

const idParams = { type: "object", properties: { id: { type: "string", format: "uuid" } }, required: ["id"] } as const;

const rangeQuery = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  limit: z.coerce.number().int().positive().max(5000).optional(),
});

const rangeQueryDoc = {
  type: "object",
  properties: {
    from: { type: "string", format: "date-time", description: "ISO 8601, inclusive" },
    to: { type: "string", format: "date-time", description: "ISO 8601, inclusive" },
    limit: { type: "integer", minimum: 1, maximum: 5000, description: "Default 500, newest first" },
  },
} as const;

const styleQueryDoc = {
  type: "object",
  properties: {
    days: {
      type: "integer",
      minimum: 1,
      maximum: MAX_WINDOW_DAYS,
      default: 7,
      description:
        "Ventana de los últimos N días, terminando ahora. **Se ignora si envías `from` y `to`** " +
        "(si lo incluyes junto a ellos debe seguir siendo un valor válido).",
    },
    from: {
      type: "string",
      format: "date-time",
      description:
        "Inicio exacto del tramo (ISO 8601, inclusive), p. ej. el inicio del turno de un chofer. " +
        "Debe enviarse junto con `to`; entonces reemplaza a `days`.",
    },
    to: {
      type: "string",
      format: "date-time",
      description:
        "Fin exacto del tramo (ISO 8601, inclusive). Si está en el futuro se recorta a \"ahora\". " +
        `Debe ser posterior a \`from\` y el tramo no puede superar ${MAX_WINDOW_DAYS} días. ` +
        "Solo cuentan las posiciones dentro del tramo: un incidente que empiece fuera no se cuenta, y un exceso de " +
        "velocidad que cruce el borde se evalúa solo con la parte de dentro.",
    },
    speedLimit: {
      type: "number",
      minimum: 10,
      maximum: 300,
      default: DEFAULT_SPEED_LIMIT_KMH,
      description: "km/h above which a stretch counts as speeding",
    },
  },
} as const;

const WINDOW_DOC =
  "**Tramo exacto:** con `from` y `to` se calcula solo ese intervalo (útil para puntuar a un chofer en su horario). " +
  "`from` y `to` van siempre juntos, `from` < `to`, máximo 31 días; el rango efectivo se devuelve en `from`/`to`. " +
  "**Datos crudos:** `incidents`, `distanceKm`, `drivingHours`, `trips`, `samples` y `quality` se devuelven siempre, " +
  "aunque `scores` sea null (p. ej. `insufficient_data` por menos de 20 km): así puedes sumar incidentes y km de varios " +
  "tramos y calcular el puntaje con la misma fórmula. Una categoría que el dispositivo no puede detectar viene como null. ";

// ---------------------------------------------------------------------------------------------------------------------------------
// Driving events and red speed cameras, per vehicle or for the whole fleet.

const FLEET_RANGE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const FLEET_CONCURRENCY = 3;

const eventsRange = z.object({ from: z.coerce.date(), to: z.coerce.date() });

const eventsRangeDoc = {
  type: "object",
  required: ["from", "to"],
  properties: {
    from: { type: "string", format: "date-time", description: "Inicio del tramo (ISO 8601, inclusive)" },
    to: { type: "string", format: "date-time", description: "Fin del tramo (ISO 8601, inclusive)" },
  },
} as const;

/** The range of a request, or the error to send back. */
function parseEventsRange(query: unknown, maxDays: number): { ok: true; from: Date; to: Date } | { ok: false; error: string } {
  const parsed = eventsRange.safeParse(query);
  if (!parsed.success) return { ok: false, error: "`from` y `to` son obligatorios y deben ser fechas ISO 8601, p. ej. 2026-12-01T00:00:00Z" };
  const { from, to } = parsed.data;
  if (to <= from) return { ok: false, error: "`to` debe ser posterior a `from`" };
  if (to.getTime() - from.getTime() > maxDays * DAY_MS) return { ok: false, error: `El tramo no puede superar ${maxDays} días` };
  return { ok: true, from, to };
}

/** Runs `work` on every item, a few at a time, keeping the order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]!);
      }
    }),
  );
  return results;
}

const INCIDENT_TYPES = ["speeding", "harshBraking", "harshAcceleration", "harshCornering"] as const;

const incidentSchema = {
  type: "object",
  properties: {
    type: { type: "string", enum: INCIDENT_TYPES, description: "speeding = exceso de velocidad; harshBraking = frenada brusca; harshAcceleration = aceleración brusca; harshCornering = giro brusco" },
    ts: { type: "string", format: "date-time" },
    lat: { type: "number" },
    lng: { type: "number" },
    speedKmh: { type: "number", description: "Velocidad (en un exceso de velocidad, el pico)" },
    fromSpeedKmh: { type: "number", nullable: true, description: "Velocidad de partida, en frenadas y aceleraciones bruscas" },
    turnAngleDeg: { type: "number", nullable: true, description: "Ángulo del giro, en giros bruscos" },
    speedLimitKmh: { type: "number", description: "Límite con el que se evaluó (el de la vía en excesos de velocidad)" },
  },
} as const;

const vehicleIdentityProperties = {
  vehicleId: { type: "string", format: "uuid" },
  name: { type: "string" },
  plate: { type: "string", nullable: true },
  fleetGroup: { type: "string", nullable: true },
} as const;

const vehicleIncidentsProperties = {
  ...vehicleIdentityProperties,
  total: { type: "integer" },
  counts: {
    type: "object",
    properties: { speeding: { type: "integer" }, harshBraking: { type: "integer" }, harshAcceleration: { type: "integer" }, harshCornering: { type: "integer" } },
  },
  truncated: { type: "boolean", description: `true si hubo más de ${MAX_INCIDENTS} eventos: solo se devuelven los más recientes. Pide un tramo más corto.` },
  incidents: { type: "array", items: incidentSchema, description: "De más antiguo a más reciente" },
} as const;

const cameraFineSchema = {
  type: "object",
  properties: {
    ts: { type: "string", format: "date-time", description: "Cuándo pasó por la telecámara" },
    cameraId: { type: "string", format: "uuid" },
    name: { type: "string", nullable: true },
    lat: { type: "number" },
    lng: { type: "number" },
    limitKmh: { type: "number", description: "Límite que controla la telecámara" },
    speedKmh: { type: "number", description: "Velocidad del vehículo al pasar" },
    overByKmh: { type: "number", description: "Cuánto superó el límite" },
  },
} as const;

const vehicleCameraFinesProperties = {
  ...vehicleIdentityProperties,
  total: { type: "integer" },
  truncated: { type: "boolean", description: "true si el tramo tenía demasiados reportes para leerlo entero: pide un tramo más corto." },
  fines: { type: "array", items: cameraFineSchema, description: "De más antiguo a más reciente" },
} as const;

function identityOf(vehicle: Vehicle) {
  return { vehicleId: vehicle.id, name: vehicle.name, plate: vehicle.plate, fleetGroup: vehicle.fleetGroup };
}

async function incidentsOfVehicle(vehicle: Vehicle, from: Date, to: Date) {
  const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
  const list = await getIncidentsBetween(windows, from, to, vehicle.speedLimitKmh ?? DEFAULT_SPEED_LIMIT_KMH, { roadOf: vehicle.id, harsh: true, calibrated: true });
  const counts = { speeding: 0, harshBraking: 0, harshAcceleration: 0, harshCornering: 0 };
  for (const incident of list) counts[incident.type]++;
  return {
    ...identityOf(vehicle),
    total: list.length,
    counts,
    truncated: list.length >= MAX_INCIDENTS,
    incidents: list.map((i) => ({
      type: i.type,
      ts: i.ts,
      lat: i.lat,
      lng: i.lng,
      speedKmh: i.speed,
      fromSpeedKmh: i.fromSpeed,
      turnAngleDeg: i.angleDelta,
      speedLimitKmh: i.speedLimit,
    })),
  };
}

async function cameraFinesOfVehicle(vehicle: Vehicle, from: Date, to: Date) {
  const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
  const { fines, truncated } = windows.length === 0 ? { fines: [], truncated: false } : await getCameraFines(windows, from, to);
  return { ...identityOf(vehicle), total: fines.length, truncated, fines };
}

const DOCS_HTML = `<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>OneTrack API v1</title>
    <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css" />
  </head>
  <body>
    <div id="ui"></div>
    <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
    <script>
      SwaggerUIBundle({ url: "/v1/openapi.json", dom_id: "#ui", persistAuthorization: true });
    </script>
  </body>
</html>`;

export async function publicApiRoutes(app: FastifyInstance): Promise<void> {
  // A second, independent OpenAPI document that only sees the routes of this plugin.
  await app.register(swagger, {
    decorator: "swaggerPublic",
    openapi: {
      openapi: "3.0.0",
      info: {
        title: "OneTrack API v1 (solo lectura)",
        description:
          "Datos de los vehículos de tu organización para integrarlos en otras apps. **Solo lectura**: " +
          "no existe ninguna operación que cree, modifique o borre datos. Autenticación con una API key " +
          "(se crea en OneTrack > API Keys) en el header `Authorization: Bearer osk_live_...`. " +
          `Límite: ${env.PUBLIC_API_RATE_LIMIT_PER_MIN} peticiones por minuto por key.`,
        version: "1.0.0",
      },
      servers: [{ url: env.PUBLIC_API_URL, description: "API" }],
      tags: [
        { name: "Acceso", description: "Qué puede ver la API key que estás usando" },
        { name: "Vehículos", description: "Vehículos y su última posición" },
        { name: "Posiciones", description: "Histórico de posiciones y eventos" },
        { name: "Estilo de conducción", description: "Puntajes de manejo (1-100) por vehículo" },
        { name: "Peajes", description: "Ubicación de los peajes (solo con el permiso «peajes» de la key)" },
        { name: "Eventos de conducción", description: "Excesos de velocidad y maniobras bruscas de cada vehículo (solo con el permiso «incidents» de la key)" },
        { name: "Telecámaras rojas", description: "Telecámaras de velocidad que cada vehículo pasó por encima del límite: posibles multas (solo con el permiso «camera_fines» de la key)" },
        { name: "Telecámaras", description: "Ubicación de las telecámaras de velocidad (solo con el permiso «speed_cameras» de la key)" },
      ],
      components: {
        securitySchemes: {
          apiKeyAuth: { type: "http", scheme: "bearer", description: "API key de tu organización (osk_live_...)" },
        },
      },
    },
  });

  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swaggerPublic());
  app.get("/docs", { schema: { hide: true } }, async (_request, reply) => reply.type("text/html").send(DOCS_HTML));

  await app.register(async (secured) => {
    secured.addHook("onRequest", requireApiKey);
    secured.addHook("onRequest", rateLimitApiKey);

    secured.get(
      "/key",
      {
        schema: {
          tags: ["Acceso"],
          summary: "Alcance de la API key que estás usando",
          description:
            "`access: \"all\"` = ve toda la flota de la organización. `access: \"area\"` = solo ve los vehículos de `area`. " +
            "`scopes` = qué datos puede leer: `vehicles` (vehículos, posiciones, eventos y estilo de conducción), `tolls` (ubicación de peajes), " +
            "`speed_cameras` (ubicación de telecámaras de velocidad), `incidents` (eventos de conducción), `camera_fines` (telecámaras rojas). Fuera de esos permisos la API responde 403.",
          security: DOC_SECURITY,
          response: {
            200: {
              type: "object",
              properties: {
                name: { type: "string" },
                keyPrefix: { type: "string" },
                access: { type: "string", enum: ["all", "area"] },
                area: { type: "string", nullable: true },
                scopes: { type: "array", items: { type: "string", enum: ["vehicles", "tolls", "speed_cameras", "incidents", "camera_fines"] } },
              },
            },
            ...ERRORS,
          },
        },
      },
      async (request, reply) => {
        const key = await getApiKey(request.apiKeyId!);
        if (!key) return reply.code(404).send({ error: "API key not found" });
        return { name: key.name, keyPrefix: key.keyPrefix, access: key.allowedArea ? "area" : "all", area: key.allowedArea, scopes: sanitizeApiKeyScopes(key.scopes) };
      },
    );

    secured.get(
      "/tolls",
      {
        schema: {
          tags: ["Peajes"],
          summary: "Ubicación de los peajes (casetas) de Italia",
          description: "Requiere el permiso `tolls` de la key. Datos de referencia comunes a todas las organizaciones; no dicen nada de tus vehículos.",
          security: DOC_SECURITY,
          response: {
            200: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", format: "uuid" },
                  name: { type: "string" },
                  operator: { type: "string", nullable: true },
                  lat: { type: "number" },
                  lng: { type: "number" },
                },
              },
            },
            ...ERRORS,
          },
        },
      },
      async () =>
        db
          .select({ id: tollPlazas.id, name: tollPlazas.name, operator: tollPlazas.operator, lat: tollPlazas.lat, lng: tollPlazas.lng })
          .from(tollPlazas)
          .orderBy(tollPlazas.name),
    );

    secured.get(
      "/speed-cameras",
      {
        schema: {
          tags: ["Telecámaras"],
          summary: "Ubicación de las telecámaras de velocidad fijas de Italia",
          description:
            "Requiere el permiso `speed_cameras` de la key. Datos de referencia comunes a todas las organizaciones. " +
            "`maxspeed` es el límite en km/h que controla la telecámara, o null si no se conoce.",
          security: DOC_SECURITY,
          response: {
            200: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", format: "uuid" },
                  lat: { type: "number" },
                  lng: { type: "number" },
                  maxspeed: { type: "integer", nullable: true, description: "km/h" },
                  name: { type: "string", nullable: true },
                },
              },
            },
            ...ERRORS,
          },
        },
      },
      async () => db.select({ id: speedCameras.id, lat: speedCameras.lat, lng: speedCameras.lng, maxspeed: speedCameras.maxspeed, name: speedCameras.name }).from(speedCameras),
    );

    secured.get(
      "/vehicles/:id/incidents",
      {
        schema: {
          tags: ["Eventos de conducción"],
          summary: "Eventos de conducción de un vehículo: excesos de velocidad y frenadas, aceleraciones y giros bruscos",
          description:
            "Requiere el permiso `incidents` de la key. Cada evento trae fecha y hora, ubicación y las velocidades implicadas. " +
            "El exceso de velocidad se evalúa con el límite de cada vía. Máximo 31 días por consulta; si hay más de " +
            `${MAX_INCIDENTS} eventos solo se devuelven los más recientes (\`truncated: true\`): pide un tramo más corto.`,
          security: DOC_SECURITY,
          params: idParams,
          querystring: eventsRangeDoc,
          response: { 200: { type: "object", properties: { from: { type: "string", format: "date-time" }, to: { type: "string", format: "date-time" }, ...vehicleIncidentsProperties } }, ...ERRORS },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const range = parseEventsRange(request.query, MAX_WINDOW_DAYS);
        if (!range.ok) return reply.code(400).send({ error: range.error });
        const vehicle = await getVehicleForOrg(request.user.orgId, id, request.user.allowedArea);
        if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
        return { from: range.from, to: range.to, ...(await incidentsOfVehicle(vehicle, range.from, range.to)) };
      },
    );

    secured.get(
      "/incidents",
      {
        schema: {
          tags: ["Eventos de conducción"],
          summary: "Eventos de conducción de toda la flota",
          description:
            "Requiere el permiso `incidents` de la key. Lo mismo que `/v1/vehicles/{id}/incidents`, para todos los vehículos que ve la key " +
            `(los que no tuvieron eventos vienen con la lista vacía). Máximo ${FLEET_RANGE_DAYS} días por consulta.`,
          security: DOC_SECURITY,
          querystring: eventsRangeDoc,
          response: {
            200: {
              type: "object",
              properties: {
                from: { type: "string", format: "date-time" },
                to: { type: "string", format: "date-time" },
                vehicles: { type: "array", items: { type: "object", properties: vehicleIncidentsProperties } },
              },
            },
            ...ERRORS,
          },
        },
      },
      async (request, reply) => {
        const range = parseEventsRange(request.query, FLEET_RANGE_DAYS);
        if (!range.ok) return reply.code(400).send({ error: range.error });
        const fleet = await listVehiclesForOrg(request.user.orgId, request.user.allowedArea);
        const vehicles = await mapLimit(fleet, FLEET_CONCURRENCY, (vehicle) => incidentsOfVehicle(vehicle, range.from, range.to));
        return { from: range.from, to: range.to, vehicles };
      },
    );

    secured.get(
      "/vehicles/:id/speed-camera-fines",
      {
        schema: {
          tags: ["Telecámaras rojas"],
          summary: "Telecámaras rojas de un vehículo: pasos por encima del límite (posibles multas)",
          description:
            "Requiere el permiso `camera_fines` de la key. Un paso es rojo si la velocidad del vehículo fue **mayor** que el límite de la telecámara " +
            "(a 90 en una de 90 no cuenta; a 91 sí). La velocidad es la del reporte GPS más cercano al paso, y no se lista un paso sin reporte a menos de " +
            "2 minutos ni una telecámara de la que no se conoce el límite. Es una **posible** multa, no una multa confirmada. Máximo 31 días por consulta.",
          security: DOC_SECURITY,
          params: idParams,
          querystring: eventsRangeDoc,
          response: { 200: { type: "object", properties: { from: { type: "string", format: "date-time" }, to: { type: "string", format: "date-time" }, ...vehicleCameraFinesProperties } }, ...ERRORS },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const range = parseEventsRange(request.query, MAX_WINDOW_DAYS);
        if (!range.ok) return reply.code(400).send({ error: range.error });
        const vehicle = await getVehicleForOrg(request.user.orgId, id, request.user.allowedArea);
        if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
        return { from: range.from, to: range.to, ...(await cameraFinesOfVehicle(vehicle, range.from, range.to)) };
      },
    );

    secured.get(
      "/speed-camera-fines",
      {
        schema: {
          tags: ["Telecámaras rojas"],
          summary: "Telecámaras rojas de toda la flota (posibles multas)",
          description:
            "Requiere el permiso `camera_fines` de la key. Lo mismo que `/v1/vehicles/{id}/speed-camera-fines`, para todos los vehículos que ve la key " +
            `(los que no tuvieron ninguna vienen con la lista vacía). Máximo ${FLEET_RANGE_DAYS} días por consulta.`,
          security: DOC_SECURITY,
          querystring: eventsRangeDoc,
          response: {
            200: {
              type: "object",
              properties: {
                from: { type: "string", format: "date-time" },
                to: { type: "string", format: "date-time" },
                vehicles: { type: "array", items: { type: "object", properties: vehicleCameraFinesProperties } },
              },
            },
            ...ERRORS,
          },
        },
      },
      async (request, reply) => {
        const range = parseEventsRange(request.query, FLEET_RANGE_DAYS);
        if (!range.ok) return reply.code(400).send({ error: range.error });
        const fleet = await listVehiclesForOrg(request.user.orgId, request.user.allowedArea);
        const vehicles = await mapLimit(fleet, FLEET_CONCURRENCY, (vehicle) => cameraFinesOfVehicle(vehicle, range.from, range.to));
        return { from: range.from, to: range.to, vehicles };
      },
    );

    secured.get(
      "/vehicles",
      {
        schema: {
          tags: ["Vehículos"],
          summary: "Vehículos de la organización, cada uno con su última posición",
          security: DOC_SECURITY,
          response: { 200: { type: "array", items: vehicleSchema }, ...ERRORS },
        },
      },
      async (request) => listPublicVehicles(request.user.orgId, { allowedArea: request.user.allowedArea }),
    );

    secured.get(
      "/vehicles/:id",
      {
        schema: {
          tags: ["Vehículos"],
          summary: "Un vehículo con su última posición",
          security: DOC_SECURITY,
          params: idParams,
          response: { 200: vehicleSchema, ...ERRORS },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const [vehicle] = await listPublicVehicles(request.user.orgId, { vehicleId: id, allowedArea: request.user.allowedArea });
        if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
        return vehicle;
      },
    );

    secured.get(
      "/vehicles/:id/positions/latest",
      {
        schema: {
          tags: ["Posiciones"],
          summary: "Última posición conocida de un vehículo",
          security: DOC_SECURITY,
          params: idParams,
          response: { 200: positionSchema, ...ERRORS },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const [vehicle] = await listPublicVehicles(request.user.orgId, { vehicleId: id, allowedArea: request.user.allowedArea });
        if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
        if (!vehicle.lastPosition) return reply.code(404).send({ error: "No positions recorded yet" });
        return vehicle.lastPosition;
      },
    );

    secured.get(
      "/vehicles/:id/positions",
      {
        schema: {
          tags: ["Posiciones"],
          summary: "Histórico de posiciones de un vehículo (más recientes primero)",
          security: DOC_SECURITY,
          params: idParams,
          querystring: rangeQueryDoc,
          response: { 200: { type: "array", items: positionSchema }, ...ERRORS },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const parsed = rangeQuery.safeParse(request.query);
        if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

        const vehicle = await getVehicleForOrg(request.user.orgId, id, request.user.allowedArea);
        if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
        // The vehicle's history is what each device it carried recorded while it was on it.
        const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
        if (windows.length === 0) return [];

        return (await getPositionHistory({ windows, ...parsed.data })).map(toPublicPosition);
      },
    );

    secured.get(
      "/vehicles/:id/events",
      {
        schema: {
          tags: ["Posiciones"],
          summary: "Eventos del vehículo (cambios de ignición y de movimiento)",
          security: DOC_SECURITY,
          params: idParams,
          querystring: rangeQueryDoc,
          response: {
            200: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  ts: { type: "string", format: "date-time" },
                  type: { type: "string" },
                  payload: { type: "object", additionalProperties: true },
                },
              },
            },
            ...ERRORS,
          },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const parsed = rangeQuery.safeParse(request.query);
        if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });

        const vehicle = await getVehicleForOrg(request.user.orgId, id, request.user.allowedArea);
        if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
        const windows = await getVehicleDeviceWindows(vehicle.id, vehicle.deviceId);
        if (windows.length === 0) return [];

        return (await getDeviceEvents({ windows, ...parsed.data })).map(toPublicEvent);
      },
    );

    secured.get(
      "/driving-style",
      {
        schema: {
          tags: ["Estilo de conducción"],
          summary: "Puntajes de estilo de conducción de toda la flota",
          description:
            "Cada puntaje va de 1 a 100 (100 = sin incidentes). Se calcula por cada 100 km recorridos —cada incidente " +
            `por 100 km resta ${DRIVING_RULES.pointsPerIncidentPer100Km} puntos, mínimo 1—, así que un vehículo que maneja mucho ` +
            "no se penaliza frente a uno que maneja poco. Frenadas, aceleraciones y giros bruscos se detectan por su " +
            "aceleración física (m/s²); un exceso de velocidad cuenta si se mantiene al menos " +
            `${DRIVING_RULES.speedingMinSeconds} s. \`overall\` es el promedio de las categorías disponibles. ` +
            "Revisa `quality` antes de usar los puntajes. " +
            WINDOW_DOC +
            "Los resultados se cachean 5 minutos (1 hora si el tramo `to` terminó hace más de 10 minutos).",
          security: DOC_SECURITY,
          querystring: styleQueryDoc,
          response: {
            200: {
              type: "object",
              properties: { ...periodProperties, rules: rulesSchema, vehicles: { type: "array", items: vehicleStyleSchema } },
            },
            ...ERRORS,
          },
        },
      },
      async (request, reply) => {
        const resolved = resolveDrivingWindow(request.query);
        if (!resolved.ok) return reply.code(400).send({ error: resolved.error });
        const { window } = resolved;
        const result = await getDrivingStyle({
          orgId: request.user.orgId,
          allowedArea: request.user.allowedArea,
          days: window.days,
          from: window.from,
          to: window.to,
          speedLimitKmh: window.speedLimitKmh,
        });
        return { ...result, rules: DRIVING_RULES };
      },
    );

    secured.get(
      "/vehicles/:id/driving-style",
      {
        schema: {
          tags: ["Estilo de conducción"],
          summary: "Puntajes de estilo de conducción de un vehículo",
          description:
            "Mismas reglas y fórmula que `/v1/driving-style`, para un solo vehículo. " +
            WINDOW_DOC +
            "Los resultados se cachean 5 minutos (1 hora si el tramo `to` terminó hace más de 10 minutos).",
          security: DOC_SECURITY,
          params: idParams,
          querystring: styleQueryDoc,
          response: { 200: { type: "object", properties: { ...periodProperties, rules: rulesSchema, ...vehicleStyleProperties } }, ...ERRORS },
        },
      },
      async (request, reply) => {
        const { id } = request.params as { id: string };
        const resolved = resolveDrivingWindow(request.query);
        if (!resolved.ok) return reply.code(400).send({ error: resolved.error });
        const { window } = resolved;

        const result = await getDrivingStyle({
          orgId: request.user.orgId,
          allowedArea: request.user.allowedArea,
          vehicleId: id,
          days: window.days,
          from: window.from,
          to: window.to,
          speedLimitKmh: window.speedLimitKmh,
        });
        const [vehicle] = result.vehicles;
        if (!vehicle) return reply.code(404).send({ error: "Vehicle not found" });
        return { days: result.days, speedLimitKmh: result.speedLimitKmh, from: result.from, to: result.to, rules: DRIVING_RULES, ...vehicle };
      },
    );
  });
}
