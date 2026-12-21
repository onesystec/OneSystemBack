import { and, eq, inArray, lt } from "drizzle-orm";
import { db } from "../db/client.js";
import { deviceEvents, devices, organizations, positions, userProducts, users, vehicles } from "../db/schema/index.js";
import { publishPosition } from "../realtime/gateway.js";
import { hashPassword, verifyPassword } from "./auth.service.js";
import { DEMO_PLAN } from "./demoPlan.js";
import { DEMO_VEHICLES, demoRecords } from "./demoFleet.js";
import { touchLastSeen } from "./device.service.js";
import { MODULE_KEYS } from "./modules.js";
import { getLatestPosition, storeAvlRecords } from "./position.service.js";

/**
 * The demonstration company: invented vehicles and one read-only user, so that someone outside (Google Play's review) can see the app
 * working without seeing any client. It exists only while DEMO_REVIEWER_PASSWORD is set. Its organization is marked by plan "demo";
 * nothing here writes to any other organization.
 */
export { DEMO_PLAN };
export const DEMO_EMAIL = "demo@onesystec.com";
const DEMO_NAME = "Trasporti Demo";
/** How much of the invented past is kept: enough for the history and the reports, without filling the database. */
const KEPT_DAYS = 14;
const BATCH = 500;

/** Creates what is missing and keeps the user's password the one in the configuration. Safe to run at every start. */
export async function ensureDemoCompany(password: string): Promise<{ orgId: string }> {
  const [existing] = await db
    .select({ id: users.id, orgId: users.orgId, passwordHash: users.passwordHash, plan: organizations.plan })
    .from(users)
    .innerJoin(organizations, eq(organizations.id, users.orgId))
    .where(eq(users.email, DEMO_EMAIL))
    .limit(1);
  if (existing && existing.plan !== DEMO_PLAN) throw new Error(`${DEMO_EMAIL} already belongs to a real account: the demo company was not touched`);

  let orgId = existing?.orgId;
  if (!orgId) {
    const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.plan, DEMO_PLAN)).limit(1);
    orgId = org?.id ?? (await db.insert(organizations).values({ name: DEMO_NAME, plan: DEMO_PLAN }).returning())[0]!.id;
  }

  if (!existing) {
    const [user] = await db
      .insert(users)
      .values({ orgId, name: "Demo", email: DEMO_EMAIL, passwordHash: await hashPassword(password), role: "viewer", modules: MODULE_KEYS.filter((key) => key !== "peajes") })
      .returning();
    await db.insert(userProducts).values({ userId: user!.id, productKey: "gps" });
  } else if (!(await verifyPassword(existing.passwordHash, password))) {
    await db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, existing.id));
  }

  for (const demo of DEMO_VEHICLES) {
    const [found] = await db.select({ id: devices.id }).from(devices).where(eq(devices.imei, demo.imei)).limit(1);
    if (found) continue;
    const [device] = await db.insert(devices).values({ orgId, imei: demo.imei, status: "active" }).returning();
    await db.insert(vehicles).values({ orgId, name: demo.name, plate: demo.plate, brand: demo.brand, model: demo.model, deviceId: device!.id });
  }
  return { orgId };
}

/** Writes what the demo trackers recorded since the last time (the whole kept past the first time) and forgets what is older. */
export async function advanceDemoFleet(orgId: string, now: Date = new Date()): Promise<void> {
  const oldest = new Date(now.getTime() - KEPT_DAYS * 86_400_000);
  const owned = await db
    .select({ id: devices.id, imei: devices.imei })
    .from(devices)
    .where(and(eq(devices.orgId, orgId), inArray(devices.imei, DEMO_VEHICLES.map((demo) => demo.imei))));

  for (const device of owned) {
    const demo = DEMO_VEHICLES.find((v) => v.imei === device.imei)!;
    const last = await getLatestPosition(device.id);
    const from = Math.max(last?.ts.getTime() ?? 0, oldest.getTime());
    const records = demoRecords(demo, from, now.getTime());
    if (records.length === 0) continue;
    for (let i = 0; i < records.length; i += BATCH) await storeAvlRecords(device.id, records.slice(i, i + BATCH));
    await touchLastSeen(device.id);
    const latest = await getLatestPosition(device.id);
    if (latest) publishPosition(orgId, device.id, latest);
  }

  const ids = owned.map((device) => device.id);
  if (ids.length === 0) return;
  await db.delete(positions).where(and(inArray(positions.deviceId, ids), lt(positions.ts, oldest)));
  await db.delete(deviceEvents).where(and(inArray(deviceEvents.deviceId, ids), lt(deviceEvents.ts, oldest)));
}
