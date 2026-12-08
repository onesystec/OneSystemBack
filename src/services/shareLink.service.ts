import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { vehicleShareLinks, vehicles } from "../db/schema/index.js";
import { getLatestPosition, hasFix } from "./position.service.js";

/** How long a link may last, in hours: one hour, a working day, a day, a week. */
export const SHARE_HOURS = [1, 8, 24, 168] as const;

/** Links of one vehicle that can be open at the same time. */
export const MAX_ACTIVE_LINKS = 10;

export class TooManyLinksError extends Error {}

export interface ShareLinkSummary {
  id: string;
  createdAt: Date;
  expiresAt: Date;
}

/** What whoever holds a link is told: which vehicle and where it is now. No driver, no history, no ids. */
export interface LiveShare {
  vehicle: string;
  expiresAt: Date;
  position: { lat: number; lng: number; speed: number; angle: number; ts: Date } | null;
}

export const hashShareToken = (token: string): string => createHash("sha256").update(token).digest("hex");

const stillOpen = (now: Date) => and(isNull(vehicleShareLinks.revokedAt), gt(vehicleShareLinks.expiresAt, now));

export async function listShareLinks(orgId: string, vehicleId: string, now = new Date()): Promise<ShareLinkSummary[]> {
  return db
    .select({ id: vehicleShareLinks.id, createdAt: vehicleShareLinks.createdAt, expiresAt: vehicleShareLinks.expiresAt })
    .from(vehicleShareLinks)
    .where(and(eq(vehicleShareLinks.orgId, orgId), eq(vehicleShareLinks.vehicleId, vehicleId), stillOpen(now)))
    .orderBy(desc(vehicleShareLinks.createdAt));
}

/** The secret goes back to whoever asked and is not kept: only its hash is. */
export async function createShareLink(
  input: { orgId: string; vehicleId: string; userId: string; hours: number },
  now = new Date(),
): Promise<ShareLinkSummary & { token: string }> {
  if ((await listShareLinks(input.orgId, input.vehicleId, now)).length >= MAX_ACTIVE_LINKS) throw new TooManyLinksError();
  const token = randomBytes(32).toString("base64url");
  const [row] = await db
    .insert(vehicleShareLinks)
    .values({
      orgId: input.orgId,
      vehicleId: input.vehicleId,
      createdBy: input.userId,
      tokenHash: hashShareToken(token),
      expiresAt: new Date(now.getTime() + input.hours * 3_600_000),
    })
    .returning({ id: vehicleShareLinks.id, createdAt: vehicleShareLinks.createdAt, expiresAt: vehicleShareLinks.expiresAt });
  return { ...row!, token };
}

export async function revokeShareLink(orgId: string, vehicleId: string, linkId: string, now = new Date()): Promise<boolean> {
  const rows = await db
    .update(vehicleShareLinks)
    .set({ revokedAt: now })
    .where(and(eq(vehicleShareLinks.id, linkId), eq(vehicleShareLinks.orgId, orgId), eq(vehicleShareLinks.vehicleId, vehicleId), isNull(vehicleShareLinks.revokedAt)))
    .returning({ id: vehicleShareLinks.id });
  return rows.length > 0;
}

/** The link behind a secret, while it is open and its vehicle still belongs to whoever shared it. */
export async function findOpenShare(token: string, now = new Date()) {
  const [row] = await db
    .select({
      id: vehicleShareLinks.id,
      expiresAt: vehicleShareLinks.expiresAt,
      name: vehicles.name,
      plate: vehicles.plate,
      deviceId: vehicles.deviceId,
    })
    .from(vehicleShareLinks)
    .innerJoin(vehicles, and(eq(vehicles.id, vehicleShareLinks.vehicleId), eq(vehicles.orgId, vehicleShareLinks.orgId)))
    .where(and(eq(vehicleShareLinks.tokenHash, hashShareToken(token)), stillOpen(now)))
    .limit(1);
  return row;
}

export async function liveShareOf(share: { expiresAt: Date; name: string; plate: string | null; deviceId: string | null }): Promise<LiveShare> {
  const latest = share.deviceId ? await getLatestPosition(share.deviceId) : undefined;
  return {
    vehicle: share.plate || share.name,
    expiresAt: share.expiresAt,
    position: latest && hasFix(latest) ? { lat: latest.lat, lng: latest.lng, speed: latest.speed, angle: latest.angle, ts: latest.ts } : null,
  };
}
