import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  TCP_PORT: z.coerce.number().int().positive().default(5027),
  TCP_HOST: z.string().default("0.0.0.0"),
  // Guards on the trackers' port. Every tracker arrives through Railway's TCP proxy (one shared address), so there is no per-address
  // limit: a quiet connection is closed (the tracker simply reconnects when it next reports), the open connections are capped, and
  // only so many never-seen IMEIs register per hour (trackers already known always get in).
  TCP_IDLE_TIMEOUT_MINUTES: z.coerce.number().positive().default(30),
  TCP_MAX_CONNECTIONS: z.coerce.number().int().positive().default(2000),
  TCP_NEW_DEVICES_PER_HOUR: z.coerce.number().int().positive().default(60),
  HTTP_PORT: z.coerce.number().int().positive().default(3000),
  HTTP_HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  JWT_SECRET: z.string().min(1, "JWT_SECRET is required"),
  // Key that encrypts the authenticator (TOTP) secrets in the database. Left unset, one is derived from JWT_SECRET, and then
  // rotating JWT_SECRET would make those secrets unreadable: set this (16+ random characters) before you ever need to rotate.
  // Secrets stored earlier keep working after it is set: each one says which key made it.
  TOTP_ENCRYPTION_KEY: z.string().min(16).optional(),
  // "false" lifts the rule that owners and admins must use an authenticator app to sign in (an emergency switch, e.g. if
  // the email/phone side is down). On by default.
  ADMIN_TOTP_REQUIRED: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() !== "false"),
  // Switches on the demonstration company (invented vehicles and the read-only user demo@onesystec.com, see demoCompany.service.ts),
  // with this as that user's password. Meant for app store reviewers: no client data is visible to it. Unset: nothing is created.
  DEMO_REVIEWER_PASSWORD: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(10).optional()),
  // Comma-separated list of origins allowed to call the API from a browser (the frontend's URL(s)).
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  // Public base URL of this API, shown as the server in the OpenAPI docs (/docs).
  PUBLIC_API_URL: z.string().default("http://localhost:3000"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  // "true" logs every chunk the TCP server receives and every reply it sends, in full hex. Off by default: it fills Railway's logs.
  DEBUG_TCP: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() === "true"),
  // "true" serves the internal API's interactive docs at /docs. Off by default: they map every internal endpoint for anyone who looks.
  // The public API's own docs (/v1/docs) are always served — integrators need them.
  INTERNAL_API_DOCS: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() === "true"),
  // Max requests per minute for each API key on the public /v1 API.
  PUBLIC_API_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(120),
  // Email alerts (Resend). Left unset, the alert scheduler still runs (so idling/geofence
  // state keeps ticking) but silently skips sending — fine for local dev.
  RESEND_API_KEY: z.string().optional(),
  // Firebase service-account key (the whole JSON, on one line) used to send push notifications to the OneTrack app
  // through FCM. Left unset, alerts still show in the app and go by email; only the phone notification is skipped.
  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  // Sender of the 6-digit sign-in codes sent by email to people signing in from a phone, e.g. "OneTrack <seguridad@tu-dominio.com>".
  // It must be an address of a domain verified in Resend (the test sender only delivers to the Resend account's owner). Left unset
  // (or without RESEND_API_KEY), the phone sign-in keeps using the authenticator app: nobody is locked out.
  AUTH_EMAIL_FROM: z.string().optional(),
  ALERT_EMAIL_FROM: z.string().default("OneTrack Alertas <onboarding@resend.dev>"),
  // Comma-separated emails of the people who run the platform (OneSystec). Only they get the cross-client administration
  // (/platform/*), whatever organization their account sits in; everyone else is a client. Unset, nobody has it.
  PLATFORM_ADMIN_EMAILS: z.string().optional(),
  // "true" also sends OneSystec's security alerts by email (needs RESEND_API_KEY). Off by default: they go by push, and the
  // daily summary comes as one quiet push instead.
  PLATFORM_SECURITY_EMAIL: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() === "true"),
  ALERT_EVAL_INTERVAL_MINUTES: z.coerce.number().positive().default(5),
  // Shared secret for signing short-lived SSO tickets handed to external products
  // (e.g. Gamonal Driver/Farmacy) so a portal user doesn't have to log in twice.
  // Must match the same env var on the receiving app. Left unset, SSO ticket
  // minting fails with a clear error but everything else still works.
  SSO_SHARED_SECRET: z.string().optional(),
  // Vista de solo lectura dentro de GMNL Logistic (POST /auth/gmnl, ver services/gmnlVista.ts). GMNL_VISTA_KEY: la misma clave que
  // ONETRACK_VISTA_KEY en GMNL (24+ caracteres). GMNL_VISTA_ORG_ID: la organización que se ve si el correo de GMNL no es de OneTrack.
  // Sin GMNL_VISTA_KEY ese endpoint responde 401 y nada más cambia.
  GMNL_VISTA_KEY: z.string().optional(),
  // Sin .uuid() a propósito: un valor mal copiado no debe impedir que arranque el servidor (se valida al usarlo).
  GMNL_VISTA_ORG_ID: z.string().optional(),
  // The backend of Gamonal Driver (its API root, ending in /api). A client's map in OneTrack also shows the Gamonal vehicles the Driver
  // admin has switched on for the map: they are asked of the Driver as that same person (see driverVehicles.service.ts).
  DRIVER_API_URL: z.string().url().default("https://appgamonaltrasportiback-vv19.onrender.com/api"),
  // Key to READ from Gamonal Driver its drivers (with phone) and who used each vehicle (its ONESYSTEC_INTEGRATION_KEY, 32+ random
  // characters, the same value on both sides). Which org that data belongs to: DRIVER_ORG_ID, or RADIUS_VELOCITY_ORG_ID when not set.
  // Without the key the sync simply does not run.
  DRIVER_INTEGRATION_KEY: z.string().min(32).optional(),
  DRIVER_ORG_ID: z.string().uuid().optional(),
  // Radius Velocity (third-party telematics) integration. Left unset, the scheduler
  // still starts but silently skips syncing — same graceful-no-op pattern as RESEND_API_KEY.
  RADIUS_VELOCITY_REFRESH_TOKEN: z.string().optional(),
  RADIUS_VELOCITY_CUSTOMER_ID: z.string().default("22716414390001"),
  // Which org synced vehicles belong to (GamonalTrasporti). Required alongside
  // RADIUS_VELOCITY_REFRESH_TOKEN for the sync to actually run.
  RADIUS_VELOCITY_ORG_ID: z.string().optional(),
  // "How long until it gets there": the destination is found with OpenStreetMap (Nominatim) and the road time comes from OSRM, both
  // free. OSRM has no live traffic, so its time is multiplied by this factor (the Gamonal Driver uses the same 1.15). Point
  // OSRM_BASE_URL at your own server for heavier use: the public one is a best-effort demo.
  OSRM_BASE_URL: z.string().url().default("https://router.project-osrm.org"),
  ETA_TRAFFIC_FACTOR: z.coerce.number().min(1).max(3).default(1.15),
  // Draws a route on the streets in Storico (Google Roads API, "Snap to Roads"). A SERVER key (not the browser's) with the Roads API
  // enabled. Unset, routes keep being drawn with straight lines between reports. Google gives 5,000 requests a month free and bills
  // the rest, so ROAD_SNAP_MONTHLY_LIMIT stops the calls for the month when it is reached (4,500 keeps it at 0 USD); raise it to pay for more.
  GOOGLE_ROADS_API_KEY: z.string().optional(),
  ROAD_SNAP_MONTHLY_LIMIT: z.coerce.number().int().min(0).default(4500),
  // The road that bridges a silence of a route (Google Routes API, "Compute Routes Essentials", the same key as the Roads API's, with the Routes API
  // enabled for it). Google gives 10,000 requests a month free: ROUTE_FILL_MONTHLY_LIMIT stops them for the month at 5,000. Without the API
  // enabled the silences stay straight lines, marked as a guess.
  ROUTE_FILL_MONTHLY_LIMIT: z.coerce.number().int().min(0).default(5000),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment configuration:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;

// A short JWT_SECRET can be guessed offline from any token, and then anyone can sign their own sessions. It only warns (a stricter
// check would stop a server already running with a short one): set 32+ random characters, e.g. `openssl rand -hex 32`.
if (env.JWT_SECRET.length < 32 && process.env.NODE_ENV !== "test") {
  console.warn(`[security] JWT_SECRET has ${env.JWT_SECRET.length} characters; use at least 32 random ones.`);
}
