// Vista de solo lectura dentro de GMNL Logistic (apartado "OneTrack" de GMNL).
// GMNL firma un pase: base64url({ e: correo, n: nombre, exp: segundos }) + "." + HMAC-SHA256 (base64url) con la clave
// "gmnl-vista:<GMNL_VISTA_KEY>". Puede traer varias firmas separadas por "." (una por cada clave que GMNL tenga para OneTrack):
// vale si cualquiera coincide. Con el pase, POST /auth/gmnl da un token de SOLO LECTURA (como el "ver la cuenta de un cliente"
// de OneSystec): la cuenta de quien tenga ese correo en OneTrack, o la organización GMNL_VISTA_ORG_ID si el correo no existe aquí.
import { createHmac, timingSafeEqual } from "node:crypto";

export const PASE_MAX_S = 12 * 60 * 60;
export const SESION_GMNL = "8h";

export function clavesGmnl(raw: string | undefined): string[] {
  return [...new Set((raw ?? "").split(",").map((k) => k.trim()).filter((k) => k.length >= 24))];
}

export function firmaPase(cuerpo: string, clave: string): string {
  return createHmac("sha256", `gmnl-vista:${clave.trim()}`).update(cuerpo).digest("base64url");
}

function igual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** { email, nombre } si el pase es válido y no caducó; null si no. */
export function verificarPase(pase: unknown, claves: string[], ahoraMs = Date.now()): { email: string; nombre: string } | null {
  if (!claves.length || typeof pase !== "string" || pase.length > 4096) return null;
  const [cuerpo, ...firmas] = pase.split(".");
  if (!cuerpo || firmas.length === 0) return null;
  const buenas = claves.map((k) => firmaPase(cuerpo, k));
  if (!firmas.some((f) => buenas.some((b) => igual(f, b)))) return null;
  let datos: { e?: unknown; n?: unknown; exp?: unknown };
  try {
    datos = JSON.parse(Buffer.from(cuerpo, "base64url").toString("utf8")) as typeof datos;
  } catch {
    return null;
  }
  const ahora = ahoraMs / 1000;
  if (!datos || typeof datos.e !== "string" || !datos.e.trim() || typeof datos.exp !== "number") return null;
  if (datos.exp < ahora || datos.exp > ahora + PASE_MAX_S) return null;
  return { email: datos.e.trim().toLowerCase().slice(0, 200), nombre: String(datos.n ?? datos.e).slice(0, 120) };
}

/** Métodos que la vista GMNL puede usar: solo leer. */
export const METODOS_LECTURA = new Set(["GET", "HEAD", "OPTIONS"]);

