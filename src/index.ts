import { migrate } from "drizzle-orm/node-postgres/migrator";
import { buildApp } from "./api/app.js";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { db } from "./db/client.js";
import { startAlertScheduler } from "./jobs/alertScheduler.js";
import { startDailyKmScheduler } from "./jobs/dailyKmScheduler.js";
import { startDemoScheduler } from "./jobs/demoScheduler.js";
import { startDriverDirectoryScheduler } from "./jobs/driverDirectoryScheduler.js";
import { startRadiusVelocityScheduler } from "./jobs/radiusVelocityScheduler.js";
import { startReportScheduler } from "./jobs/reportScheduler.js";
import { startRoadDrivingScheduler } from "./jobs/roadDrivingScheduler.js";
import { publishPosition } from "./realtime/gateway.js";
import { dispatchPendingCommands, recordCommandResponse } from "./services/deviceCommand.service.js";
import { isPushConfigured } from "./services/push.service.js";
import { findOrCreateDeviceByImei, identifyConnectingDevice, touchLastSeen } from "./services/device.service.js";
import { getLatestPosition, storeAvlRecords } from "./services/position.service.js";
import { startTcpServer } from "./tcp-server/server.js";

async function main() {
  logger.info("running migrations...");
  await migrate(db, { migrationsFolder: "./drizzle" });
  logger.info("migrations complete");

  const app = await buildApp();
  await app.listen({ host: env.HTTP_HOST, port: env.HTTP_PORT });
  logger.info({ host: env.HTTP_HOST, port: env.HTTP_PORT }, "HTTP API listening");

  logger.info({ enabled: isPushConfigured() }, "push notifications (FIREBASE_SERVICE_ACCOUNT_JSON)");
  startAlertScheduler();
  startRadiusVelocityScheduler();
  startDailyKmScheduler();
  startRoadDrivingScheduler();
  startDriverDirectoryScheduler();
  startReportScheduler();
  startDemoScheduler();

  await startTcpServer({
    onIdentify: async (imei) => {
      // A known tracker always gets in. A new one is registered as "unclaimed" (a user later claims it via POST /devices/claim)
      // only if its IMEI is real and the hourly budget of new trackers is not spent.
      const outcome = await identifyConnectingDevice(imei);
      if ("refused" in outcome) {
        logger.warn({ imei, reason: outcome.refused }, `[tcp] new IMEI refused: ${outcome.refused}`);
        return { accepted: false };
      }
      return { accepted: true, registered: outcome.device.orgId !== null };
    },

    onPacket: async (imei, packet) => {
      const device = await findOrCreateDeviceByImei(imei);
      await touchLastSeen(device.id);
      await storeAvlRecords(device.id, packet.records);

      if (packet.records.length > 0) {
        const latest = await getLatestPosition(device.id);
        // A device nobody has claimed yet has no org: only OneSystec's all-clients map hears it.
        if (latest) publishPosition(device.orgId, device.id, latest);
      }
    },

    // The device is connected right now and has its ACK, so a waiting lock/unlock can go out.
    onPacketAcked: async (imei) => {
      const device = await findOrCreateDeviceByImei(imei);
      await dispatchPendingCommands(device).catch((err: unknown) => logger.error({ err, imei }, "dispatching device commands failed"));
    },

    onCommandResponse: async (imei, text) => {
      const device = await findOrCreateDeviceByImei(imei);
      await recordCommandResponse(device.id, text);
    },

    onDisconnect: () => {
      // Nothing to clean up: device state lives in the DB, not in the connection.
    },
  });
}

main().catch((err) => {
  logger.error({ err }, "fatal error starting OneSystec backend");
  process.exit(1);
});
