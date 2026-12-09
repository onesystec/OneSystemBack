import { randomBytes } from "node:crypto";
import { and, count, desc, eq, gt, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { trustedDevices } from "../db/schema/index.js";
import { DEMO_EMAIL } from "./demoCompany.service.js";
import { describeDevice, hashSecret, sameHash } from "./userSession.service.js";

/** How many phones of one account may sign in with fingerprint or face alone. The next ones keep confirming by email every time. */
export const MAX_TRUSTED_DEVICES = 3;
/** A phone that is not used for this long stops being trusted (and stops taking one of the places). */
export const TRUSTED_DEVICE_IDLE_MS = 90 * 86_400_000;

const alive = (userId: string, now: Date) =>
  and(eq(trustedDevices.userId, userId), isNull(trustedDevices.revokedAt), gt(trustedDevices.lastUsedAt, new Date(now.getTime() - TRUSTED_DEVICE_IDLE_MS)));

/**
 * The demonstration account that Google Play's reviewers use has no second step by design (they cannot read a mailbox), so the
 * rule "a new phone confirms by email" does not apply to it.
 */
export const skipsEmailConfirmation = (email: string): boolean => email.trim().toLowerCase() === DEMO_EMAIL;

export type EnrollResult = { outcome: "ok"; deviceId: string; secret: string; label: string } | { outcome: "limit" };

/** Registers the phone making the request. The secret is shown once: the app keeps it behind the biometric prompt. */
export async function enrollTrustedDevice(userId: string, userAgent: string | undefined, now: Date = new Date()): Promise<EnrollResult> {
  const [{ total } = { total: 0 }] = await db.select({ total: count() }).from(trustedDevices).where(alive(userId, now));
  if (total >= MAX_TRUSTED_DEVICES) return { outcome: "limit" };
  const secret = randomBytes(32).toString("base64url");
  const label = describeDevice(userAgent, "app");
  const [row] = await db
    .insert(trustedDevices)
    .values({ userId, secretHash: hashSecret(secret), label, createdAt: now, lastUsedAt: now })
    .returning({ id: trustedDevices.id });
  return { outcome: "ok", deviceId: row!.id, secret, label };
}

export type DeviceLoginResult =
  | { outcome: "ok"; userId: string }
  /** Unknown, removed, idle for too long, or a wrong secret: the app falls back to the password and the email. */
  | { outcome: "invalid" }
  /** The account has more phones than it may trust (the limit was lowered, or rows were added by hand): email again. */
  | { outcome: "limit" };

/** Checks a phone's id and secret. A right one counts as use (it keeps the phone from going idle). */
export async function loginWithTrustedDevice(deviceId: string, secret: string, now: Date = new Date()): Promise<DeviceLoginResult> {
  const [device] = await db.select().from(trustedDevices).where(eq(trustedDevices.id, deviceId)).limit(1);
  if (!device || device.revokedAt) return { outcome: "invalid" };
  if (!sameHash(hashSecret(secret), device.secretHash)) return { outcome: "invalid" };
  if (device.lastUsedAt.getTime() <= now.getTime() - TRUSTED_DEVICE_IDLE_MS) return { outcome: "invalid" };
  const [{ total } = { total: 0 }] = await db.select({ total: count() }).from(trustedDevices).where(alive(device.userId, now));
  if (total > MAX_TRUSTED_DEVICES) return { outcome: "limit" };
  await db.update(trustedDevices).set({ lastUsedAt: now }).where(eq(trustedDevices.id, device.id));
  return { outcome: "ok", userId: device.userId };
}

export interface TrustedDeviceSummary {
  id: string;
  label: string;
  createdAt: Date;
  lastUsedAt: Date;
}

export async function listTrustedDevices(userId: string, now: Date = new Date()): Promise<TrustedDeviceSummary[]> {
  return db
    .select({ id: trustedDevices.id, label: trustedDevices.label, createdAt: trustedDevices.createdAt, lastUsedAt: trustedDevices.lastUsedAt })
    .from(trustedDevices)
    .where(alive(userId, now))
    .orderBy(desc(trustedDevices.lastUsedAt));
}

/** Removes one of this user's phones. False if it isn't theirs or is already gone. */
export async function revokeTrustedDevice(userId: string, deviceId: string, now: Date = new Date()): Promise<boolean> {
  const rows = await db
    .update(trustedDevices)
    .set({ revokedAt: now })
    .where(and(eq(trustedDevices.id, deviceId), eq(trustedDevices.userId, userId), isNull(trustedDevices.revokedAt)))
    .returning({ id: trustedDevices.id });
  return rows.length > 0;
}

/** After a new password or a reset authenticator: every phone has to be confirmed by email again. */
export async function revokeAllTrustedDevices(userId: string, now: Date = new Date()): Promise<void> {
  await db.update(trustedDevices).set({ revokedAt: now }).where(and(eq(trustedDevices.userId, userId), isNull(trustedDevices.revokedAt)));
}
