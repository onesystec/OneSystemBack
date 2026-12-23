# OneTrack — SERVIDOR (OneSystemBack) · instrucciones para agentes de código

Este archivo es para cualquier asistente de código (ChatGPT/Codex, Claude u otros).
`CLAUDE.md` solo importa este archivo: las reglas se cambian aquí.

Servidor de **OneTrack**, la plataforma GPS de flotas de ONE SYSTEC: recibe los datos de los
localizadores Teltonika (FMB204, protocolo Codec 8 / 8 Extended por TCP), los guarda y los da
a las apps por API REST + WebSocket, separado por empresa (`org_id`). También alertas,
informes, peajes, cámaras de velocidad, ZTL, estilo de conducción, mantenimiento, enlaces
compartidos, API keys y OAuth para otras apps (App Piazza, GMNL Logistic, Gamonal Driver).
El dueño (Emerson) no es programador: responderle en español, claro y sin jerga.

**La web está en otro repositorio:** `onesystec/OneSystemFront`.
Si un cambio necesita las dos partes, haz un PR en cada uno y dilo en los dos.

## Forma de trabajar

- Trabaja siempre en una **rama nueva** y abre un **pull request**. No fusiones a la rama
  principal (`Maudev`) sin que Emerson lo apruebe.
- **Una sola IA por proyecto a la vez.** Si ves cambios sin guardar en la carpeta que
  no son tuyos, para y avisa: puede haber otro asistente trabajando.
- Sube los cambios a tu rama en pasos pequeños: Emerson tiene en su Mac una pantalla en
  vivo que trae de GitHub cada 20 segundos lo último de cualquier rama y le muestra el código.
- Copia local en su Mac: `/Volumes/Proyectos/onetrack/back`. Ahí el servidor **no** corre
  (necesita TimescaleDB + PostGIS); la web local usa el servidor publicado. Los archivos
  `.command` y `.claude/` de esa carpeta son locales: no los subas.
- Antes de terminar: ejecuta `npm test`, `npm run lint` y `npm run build`, y deja un resumen
  breve de lo hecho y lo pendiente.

## Estructura

```
src/
  tcp-server/    servidor TCP de los localizadores (codec8/, codec12.ts, connectionHandler.ts)
  api/           Fastify: app.ts y routes/*.routes.ts (un archivo por área)
  realtime/      WebSocket de posiciones en vivo (/realtime/positions)
  services/      lógica de negocio (*.service.ts) y cálculos puros
  jobs/          tareas periódicas (alertas, informes, km diarios, sincronización Radius Velocity...)
  db/schema/     tablas con Drizzle ORM;  db/migrate.ts aplica las migraciones
  config/env.ts  todas las variables de entorno, validadas con Zod
drizzle/         migraciones SQL generadas (una nueva por cambio; nunca editar una publicada)
test/            vitest: api/, services/, realtime/, tcp-server/;  test/tools/simulate-device.ts
scripts/         cargas de datos (peajes, cámaras, ZTL Roma) y crear clientes OAuth
.railway/        configuración de Railway;  ops/db-backup  copia de seguridad de la base
```

Archivos grandes: no leerlos enteros, buscar con `grep -n` y leer el trozo:
`services/drivingStyle.service.ts`, `reports.service.ts`, `maintenance.service.ts`,
`api/routes/publicApi.routes.ts`, `auth.routes.ts` (600–900 líneas c/u).

## Comandos

```bash
npm install
npm test               # vitest (no necesita base de datos para la mayoría)
npm run lint           # eslint, sin avisos
npm run build          # tsc
npm run db:generate    # crear migración tras cambiar src/db/schema
npm run db:migrate     # aplicar migraciones (necesita DATABASE_URL)
npm run dev            # API (HTTP_PORT 3000) + TCP (5027); necesita Postgres+TimescaleDB+PostGIS (docker compose up -d)
npm run simulate:device   # simula un FMB204 contra el servidor local
```

## Producción

- **Railway**, servicio `OneSystemBack`, rama `Maudev`, con `Dockerfile`. Base TimescaleDB en
  Railway (red privada). Puerto TCP 5027 publicado por TCP Proxy para los localizadores.
- API: https://onesystemback-production.up.railway.app (documentación en `/docs`).
- Web: https://one-system-front-two.vercel.app (repositorio `OneSystemFront`).
- **Al fusionar a `Maudev`, el servidor se reinicia**: los localizadores se reconectan solos,
  pero fusiona fuera del horario de reparto. Una migración que falle deja el servidor sin
  arrancar: pruébala antes.

## Convenciones

- Aislamiento por empresa: toda consulta filtra por `org_id` (JWT o API key).
- La gestión de API keys exige JWT; las API keys tienen permisos por sección: respétalos.
- No tocar el parser Codec 8 sin pasar sus tests contra los ejemplos oficiales de Teltonika.
- Cambios de lógica → añadir o ajustar un test en `test/`.
- Cambios de base de datos → `src/db/schema` + `npm run db:generate` (migración nueva).
- Variables de entorno nuevas → `src/config/env.ts` con valor por defecto seguro y `.env.example`.
- Nunca subas claves ni archivos `.env` al repositorio.
