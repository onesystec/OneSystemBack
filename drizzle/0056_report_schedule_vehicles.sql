ALTER TABLE "report_schedules" ADD COLUMN IF NOT EXISTS "fleet_group" varchar(100);
--> statement-breakpoint
ALTER TABLE "report_schedules" ADD COLUMN IF NOT EXISTS "vehicle_ids" uuid[];
