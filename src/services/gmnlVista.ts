// Vista de solo lectura dentro de GMNL Logistic: qué cuenta de OneTrack se ve (el pase se comprueba en gmnlPase.ts, sin base de datos).
import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { organizations, users } from "../db/schema/index.js";

export { clavesGmnl, firmaPase, METODOS_LECTURA, PASE_MAX_S, SESION_GMNL, verificarPase } from "./gmnlPase.js";

/**
 * La cuenta que se ve: la de ese correo en OneTrack (owner o admin de su organización), o, si no existe, el primer owner de
 * GMNL_VISTA_ORG_ID. null si no hay ninguna de las dos.
 */
export async function cuentaGmnl(email: string, orgId: string | undefined): Promise<{ userId: string; orgId: string } | null> {
  const [propio] = await db
    .select({ userId: users.id, orgId: users.orgId, role: users.role })
    .from(users)
    .where(sql`lower(${users.email}) = ${email.toLowerCase()}`)
    .limit(1);
  if (propio && (propio.role === "owner" || propio.role === "admin")) return { userId: propio.userId, orgId: propio.orgId };
  if (!orgId || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(orgId.trim())) return null;
  orgId = orgId.trim();
  const [owner] = await db
    .select({ userId: users.id, orgId: users.orgId })
    .from(users)
    .innerJoin(organizations, eq(users.orgId, organizations.id))
    .where(and(eq(users.orgId, orgId), eq(users.role, "owner")))
    .orderBy(asc(users.createdAt))
    .limit(1);
  return owner ?? null;
}
