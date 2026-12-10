ALTER TABLE "speed_cameras" ADD COLUMN IF NOT EXISTS "heading" smallint;--> statement-breakpoint
ALTER TABLE "speed_cameras" ADD COLUMN IF NOT EXISTS "oneway" boolean;
