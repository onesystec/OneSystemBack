import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { clavesGmnl, METODOS_LECTURA, PASE_MAX_S, verificarPase } from "../../src/services/gmnlPase.js";

const CLAVE = "clave-de-pruebas-gmnl-0123456789abcdef";
const OTRA = "otra-clave-que-no-es-la-buena-012345678";
function pase({ claves = [CLAVE], e = "socio@gamonal.test", exp = Math.floor(Date.now() / 1000) + 3600 } = {}): string {
  const cuerpo = Buffer.from(JSON.stringify({ e, n: "Socio", exp })).toString("base64url");
  return [cuerpo, ...claves.map((k) => createHmac("sha256", `gmnl-vista:${k}`).update(cuerpo).digest("base64url"))].join(".");
}

describe("pase de GMNL", () => {
  it("un pase bien firmado y vigente da el correo", () => {
    expect(verificarPase(pase(), [CLAVE])).toEqual({ email: "socio@gamonal.test", nombre: "Socio" });
  });
  it("vale si cualquiera de las firmas coincide", () => {
    expect(verificarPase(pase({ claves: [OTRA, CLAVE] }), [CLAVE])).not.toBeNull();
  });
  it("rechaza otra clave, caducado, demasiado largo, sin correo, manipulado o sin claves", () => {
    const ahora = Math.floor(Date.now() / 1000);
    expect(verificarPase(pase({ claves: [OTRA] }), [CLAVE])).toBeNull();
    expect(verificarPase(pase({ exp: ahora - 5 }), [CLAVE])).toBeNull();
    expect(verificarPase(pase({ exp: ahora + PASE_MAX_S + 60 }), [CLAVE])).toBeNull();
    expect(verificarPase(pase({ e: "" }), [CLAVE])).toBeNull();
    expect(verificarPase(`x${pase()}`, [CLAVE])).toBeNull();
    expect(verificarPase(pase(), [])).toBeNull();
    expect(verificarPase(42, [CLAVE])).toBeNull();
  });
  it("claves: separadas por coma, sin repetir ni aceptar claves cortas", () => {
    expect(clavesGmnl(` ${CLAVE}, corta, ${OTRA}, ${CLAVE}`)).toEqual([CLAVE, OTRA]);
    expect(clavesGmnl(undefined)).toEqual([]);
  });
  it("la vista solo puede leer", () => {
    expect(["GET", "HEAD", "OPTIONS"].every((m) => METODOS_LECTURA.has(m))).toBe(true);
    expect(["POST", "PUT", "PATCH", "DELETE"].some((m) => METODOS_LECTURA.has(m))).toBe(false);
  });
});
