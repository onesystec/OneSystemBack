import { and, eq, ne } from "drizzle-orm";
import { db } from "../db/client.js";
import { devices, organizations, vehicles, type NewVehicle, type Vehicle } from "../db/schema/index.js";
import { invalidateDeviceFleets } from "../realtime/deviceFleet.js";
import { DEMO_PLAN } from "./demoPlan.js";

/** `allowedArea` is a hard restriction (from the caller's JWT), not an optional UI
 * filter — when set, every read below excludes vehicles outside that área entirely,
 * including a getVehicleForOrg miss (which routes turn into a 404, never leaking that
 * the vehicle exists at all). */
export async function listVehiclesForOrg(orgId: string, allowedArea?: string | null): Promise<Vehicle[]> {
  const conditions = [eq(vehicles.orgId, orgId)];
  if (allowedArea) conditions.push(eq(vehicles.fleetGroup, allowedArea));
  return db
    .select()
    .from(vehicles)
    .where(and(...conditions));
}

/**
 * Every vehicle of every client: only for OneSystec's own people (the platform owns the hardware and sees all of it). Not the invented
 * vehicles of the demonstration company (plan "demo", the account Google Play's reviewers use): they would show up among the real ones
 * of a connected app, with made-up plates and positions.
 */
export async function listAllVehicles(): Promise<Vehicle[]> {
  const rows = await db
    .select({ vehicle: vehicles })
    .from(vehicles)
    .innerJoin(organizations, eq(organizations.id, vehicles.orgId))
    .where(ne(organizations.plan, DEMO_PLAN));
  return rows.map((row) => row.vehicle);
}

/** The organizations that have vehicles: what OneSystec's fleet-wide views go through, one client at a time (not the demonstration company). */
export async function listOrgIdsWithVehicles(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ orgId: vehicles.orgId })
    .from(vehicles)
    .innerJoin(organizations, eq(organizations.id, vehicles.orgId))
    .where(ne(organizations.plan, DEMO_PLAN));
  return rows.map((row) => row.orgId);
}

/** The clients that have vehicles, by name: what OneSystec's fleet-wide reports go through (the demonstration company is not a client). */
export async function listOrgsWithVehicles(): Promise<Array<{ id: string; name: string }>> {
  return db
    .selectDistinct({ id: organizations.id, name: organizations.name })
    .from(vehicles)
    .innerJoin(organizations, eq(organizations.id, vehicles.orgId))
    .where(ne(organizations.plan, DEMO_PLAN))
    .orderBy(organizations.name);
}

export async function getVehicleForOrg(
  orgId: string,
  vehicleId: string,
  allowedArea?: string | null,
): Promise<Vehicle | undefined> {
  const conditions = [eq(vehicles.id, vehicleId), eq(vehicles.orgId, orgId)];
  if (allowedArea) conditions.push(eq(vehicles.fleetGroup, allowedArea));
  const [row] = await db
    .select()
    .from(vehicles)
    .where(and(...conditions))
    .limit(1);
  return row;
}

/** Whether the device is one of this organization's. */
export async function deviceInOrg(orgId: string, deviceId: string): Promise<boolean> {
  const [row] = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId))).limit(1);
  return !!row;
}

export async function createVehicle(input: NewVehicle): Promise<Vehicle> {
  const [row] = await db.insert(vehicles).values(input).returning();
  invalidateDeviceFleets();
  return row!;
}

export async function updateVehicle(
  orgId: string,
  vehicleId: string,
  patch: Partial<
    Pick<NewVehicle, "name" | "plate" | "deviceId" | "fleetGroup" | "brand" | "model" | "year" | "vin" | "fuelType" | "color" | "notes" | "speedLimitKmh" | "outOfService" | "outOfServiceAt">
  >,
): Promise<Vehicle | undefined> {
  const [row] = await db
    .update(vehicles)
    .set(patch)
    .where(and(eq(vehicles.id, vehicleId), eq(vehicles.orgId, orgId)))
    .returning();
  // The live channel remembers which flota each device is in for a few seconds: a change here applies at once.
  invalidateDeviceFleets();
  return row;
}

export async function deleteVehicle(orgId: string, vehicleId: string): Promise<boolean> {
  const result = await db.delete(vehicles).where(and(eq(vehicles.id, vehicleId), eq(vehicles.orgId, orgId)));
  invalidateDeviceFleets();
  return (result.rowCount ?? 0) > 0;
}

/** Whether any of the org's vehicles belongs to this área (used to reject typos when scoping a key). */
export async function fleetGroupExists(orgId: string, fleetGroup: string): Promise<boolean> {
  const [row] = await db
    .select({ id: vehicles.id })
    .from(vehicles)
    .where(and(eq(vehicles.orgId, orgId), eq(vehicles.fleetGroup, fleetGroup)))
    .limit(1);
  return !!row;
}
