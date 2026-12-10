import type { FastifyReply, FastifyRequest } from "fastify";
import { isPlatformUser, owningOrgOf } from "../../services/platform.service.js";
import { authenticateApiKey, looksLikeApiKey } from "../../services/apiKey.service.js";
import { scopeForApiPath } from "../../services/apiKeyScopes.js";
import type { ModuleKey } from "../../services/modules.js";
import { isSessionRevoked } from "../../services/userSession.service.js";
import type { JwtPayload } from "../types.js";
import { clientHasAnyModule, getUserModules } from "../../services/userModules.service.js";
import { METODOS_LECTURA } from "../../services/gmnlPase.js";

// Vehicle-data reads that existing integrations already call with an API key before /v1
// existed. Read-only and deprecated: new integrations should use /v1, and this list should
// shrink to nothing once they have moved.
const LEGACY_API_KEY_READS = /^\/vehicles(\/[0-9a-fA-F-]{36}(\/positions(\/latest)?|\/events)?)?$/;

/**
 * An API key is a read-only credential for third-party apps: it may only GET/HEAD, and
 * only the public /v1 API (plus the legacy vehicle reads above). Everything else — every
 * write, and every settings/team/geofence/device/toll endpoint — is for logged-in users.
 */
export function isApiKeyRequestAllowed(method: string, url: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const path = url.split("?")[0]!;
  return path.startsWith("/v1/") || LEGACY_API_KEY_READS.test(path);
}

/**
 * Accepts either a user JWT (issued on login, for the frontend) or an org API key
 * (issued from the API Keys page, for third-party integrations) in the same
 * `Authorization: Bearer <token>` header, and populates request.user either way so
 * every route downstream only ever deals with { userId, orgId, role }.
 */
/** Reading is all a "viewing as a client" token may do (OneSystec looking at a client's account). */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Refuses any change made with a view-only token. Called by every route that verifies a login token itself. */
export async function rejectViewOnlyWrites(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  // GMNL Logistic only reads: it is not one of OneSystec's people, so the platform check below does not apply to it.
  if (request.user?.gmnl) {
    if (!METODOS_LECTURA.has(request.method)) await reply.code(403).send({ error: "Vista de solo lectura desde GMNL: aquí no se pueden hacer cambios" });
    return;
  }
  if (!request.user?.viewAs && !request.user?.actingAs) return;
  // The token is only good while its holder is still one of OneSystec's people.
  if (!(await isPlatformUser(request.user.userId))) {
    await reply.code(403).send({ error: "Forbidden" });
    return;
  }
  if (request.user.viewAs && !SAFE_METHODS.has(request.method)) {
    await reply.code(403).send({ error: "Estás viendo la cuenta de un cliente: es solo lectura" });
  }
}

/**
 * Whether a login token that passed the signature check is still honoured. Every token now expires (a few minutes, renewed by the
 * session behind it): the ones issued before that, which never did, are refused so that nobody stays signed in for ever on an old
 * copy. And a token whose session was ended (sign out, "sign out everywhere", a password change) stops working at once.
 */
export function isHonouredLoginToken(payload: JwtPayload): boolean {
  if (typeof payload.exp !== "number") return false;
  if (payload.sid && isSessionRevoked(payload.sid)) return false;
  return true;
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const authHeader = request.headers.authorization;
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;

  if (bearerToken && looksLikeApiKey(bearerToken)) {
    if (!isApiKeyRequestAllowed(request.method, request.url)) {
      await reply.code(403).send({ error: "API keys are read-only and can only be used on the /v1 API" });
      return;
    }
    const result = await authenticateApiKey(bearerToken);
    if (!result) {
      await reply.code(401).send({ error: "Invalid or revoked API key" });
      return;
    }
    // "viewer", not "owner": even if a write route were ever exposed by mistake, the
    // role checks on mutations would still refuse an API key.
    request.user = { userId: "api-key", orgId: result.orgId, role: "viewer", allowedArea: result.allowedArea };
    request.apiKeyId = result.keyId;
    request.apiKeyScopes = result.scopes;
    const needed = scopeForApiPath(request.url);
    if (needed && !result.scopes.includes(needed)) {
      await reply.code(403).send({ error: `This API key has no permission for "${needed}"` });
      return;
    }
    return;
  }

  try {
    await request.jwtVerify();
  } catch {
    await reply.code(401).send({ error: "Unauthorized" });
    return;
  }
  if (!isHonouredLoginToken(request.user)) {
    await reply.code(401).send({ error: "Unauthorized" });
    return;
  }
  await rejectViewOnlyWrites(request, reply);
  if (reply.sent) return;
  await scopeToOwningClient(request);
}

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * OneSystec's overview lists the vehicles and devices of every client, and the pages of one of them (its sheet, its profile, its
 * maintenance, a command) all read it inside "the caller's organization". For OneSystec that is the client that owns it: when a
 * request is about one vehicle or device (`/vehicles/:id…`, `/devices/:id…`) that belongs to another organization, and the caller is
 * one of OneSystec's people, the request is carried out on that organization. Nobody else is affected: for anyone else a thing of
 * another organization simply does not exist. A read-only look at a client's account (viewAs) is never widened this way.
 */
export async function scopeToOwningClient(request: FastifyRequest): Promise<void> {
  const route = request.routeOptions?.url ?? "";
  const kind = route.startsWith("/devices/:id") ? "device" : route.startsWith("/vehicles/:id") ? "vehicle" : null;
  if (!kind) return;
  const id = (request.params as { id?: string } | undefined)?.id;
  const owner = await platformOwner(request, kind, id);
  if (owner) request.user = { ...request.user, orgId: owner };
}

/**
 * The organization that owns this vehicle or device when the caller is one of OneSystec's people looking at a client's one (what the rule
 * above does for `/vehicles/:id` routes); undefined for everyone else and when it is the caller's own. For the routes that are about a
 * vehicle but have no id in their address (the reports ask for one in the query).
 */
async function platformOwner(request: FastifyRequest, kind: "device" | "vehicle", id: string | undefined): Promise<string | undefined> {
  if (!id || !UUID.test(id)) return undefined;
  // The caller's email is looked at first: for everyone but OneSystec's people nothing else is read.
  if (!(await seesAllClients(request))) return undefined;
  const owner = await owningOrgOf(kind, id);
  return owner && owner !== request.user.orgId ? owner : undefined;
}

/**
 * Whether the caller is one of OneSystec's people looking at their own overview, where every client's vehicles are listed: not an API
 * key, not looking at or managing one client, and not an account limited to a fleet.
 */
export async function seesAllClients(request: FastifyRequest): Promise<boolean> {
  const user = request.user;
  if (!user || request.apiKeyId || user.viewAs || user.actingAs || user.allowedArea || (user.role !== "owner" && user.role !== "admin")) return false;
  return isPlatformUser(user.userId);
}

export function owningClientOfVehicle(request: FastifyRequest, vehicleId: string): Promise<string | undefined> {
  return platformOwner(request, "vehicle", vehicleId);
}

/** For the public /v1 API: only API keys, never a login JWT. */
export async function requireApiKey(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await requireAuth(request, reply);
  if (reply.sent) return;
  if (!request.apiKeyId) {
    await reply.code(401).send({ error: "The /v1 API requires an API key (Authorization: Bearer osk_live_...)" });
  }
}

export function requireRole(...roles: Array<"owner" | "admin" | "manager" | "viewer">) {
  return async function (request: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!roles.includes(request.user.role)) {
      await reply.code(403).send({ error: "Forbidden" });
      return;
    }
  };
}

/**
 * Lets the request through only if the user has at least one of these OneTrack sections. Owner and admin have all of what
 * their organization has (OneSystec may limit it), and API keys are governed by their own rules (they never reach these routes
 * except the legacy reads). Checked against the database on every request: a change by an admin, or by OneSystec, applies at once.
 */
export function requireModule(...modules: ModuleKey[]) {
  return async function (request: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (request.apiKeyId) return;
    const granted = await getUserModules(request.user.userId);
    if (!modules.some((module) => granted.includes(module))) {
      // OneSystec's people looking at one client's vehicle (the request was carried out on that client): the client's sections count, not those of OneSystec's own account.
      if (request.user.orgId && (await seesAllClients(request)) && (await clientHasAnyModule(request.user.userId, request.user.orgId, modules))) return;
      await reply.code(403).send({ error: "Esta sección no está habilitada para tu cuenta" });
    }
  };
}

/**
 * The cross-client administration is OneSystec's alone: a logged-in owner/admin whose email is on the platform list. Not an API
 * key (those carry an org id with the viewer role), and not a client's owner, whose email simply isn't on the list.
 */
export async function requirePlatform(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { userId, role } = request.user;
  if (userId === "api-key" || (role !== "owner" && role !== "admin") || !(await isPlatformUser(userId))) {
    await reply.code(403).send({ error: "Forbidden" });
  }
}
