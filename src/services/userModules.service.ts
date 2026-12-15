import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { organizations, users } from "../db/schema/index.js";
import { resolveModules, type ModuleKey } from "./modules.js";

/** The sections the user may use right now, read from the database so a change by the admin (or by OneSystec) applies at once. */
export async function getUserModules(userId: string): Promise<ModuleKey[]> {
  const [row] = await db
    .select({ role: users.role, modules: users.modules, orgModules: organizations.modules })
    .from(users)
    .innerJoin(organizations, eq(users.orgId, organizations.id))
    .where(eq(users.id, userId))
    .limit(1);
  return row ? resolveModules(row.role, row.modules, row.orgModules) : [];
}

/**
 * Whether a section is one OneSystec's person may use on another organization's thing: `targetOrgId` is the client that owns the vehicle
 * (see scopeToOwningClient), not the person's own account. It goes by what that client has (null = everything), so the account of OneSystec
 * itself does not need every section to look at a client's.
 */
export async function clientHasAnyModule(userId: string, targetOrgId: string, modules: readonly ModuleKey[]): Promise<boolean> {
  const [own] = await db.select({ orgId: users.orgId }).from(users).where(eq(users.id, userId)).limit(1);
  if (!own || own.orgId === targetOrgId) return false;
  const [target] = await db.select({ modules: organizations.modules }).from(organizations).where(eq(organizations.id, targetOrgId)).limit(1);
  if (!target) return false;
  return target.modules === null || modules.some((module) => target.modules!.includes(module));
}

/**
 * The sections of the account OneSystec is managing (`actingAs`): what an admin of that client has, within what OneSystec allows it. The
 * person's own sections (OneSystec's) say nothing about what can be done on the client's account.
 */
export async function getManagedClientModules(orgId: string): Promise<ModuleKey[]> {
  const [org] = await db.select({ modules: organizations.modules }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
  return org ? resolveModules("admin", null, org.modules) : [];
}
