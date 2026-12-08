import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { advanceDemoFleet, ensureDemoCompany } from "../services/demoCompany.service.js";

const EVERY_MS = 60_000;

/** Keeps the demonstration company's vehicles moving. Does nothing unless DEMO_REVIEWER_PASSWORD is set. */
export function startDemoScheduler(): void {
  const password = env.DEMO_REVIEWER_PASSWORD;
  if (!password) return;

  let orgId: string | null = null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      orgId ??= (await ensureDemoCompany(password)).orgId;
      await advanceDemoFleet(orgId);
    } catch (err) {
      logger.error({ err }, "demo company: update failed");
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(() => void tick(), EVERY_MS).unref();
}
