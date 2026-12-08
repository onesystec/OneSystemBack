import { logger } from "../config/logger.js";
import { sendDueReports } from "../services/reportSchedule.service.js";

const TICK_MS = 15 * 60_000;

/** Sends the reports people asked to receive by themselves. With none asked for, it does nothing. */
export function startReportScheduler(): void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const sent = await sendDueReports();
      if (sent) logger.info({ sent }, "Automatic reports sent");
    } catch (err) {
      logger.error({ err }, "Automatic reports run failed");
    } finally {
      running = false;
    }
  };
  setInterval(() => void tick(), TICK_MS);
  setTimeout(() => void tick(), 60_000);
  logger.info({ everyMinutes: TICK_MS / 60_000 }, "Report scheduler started");
}
