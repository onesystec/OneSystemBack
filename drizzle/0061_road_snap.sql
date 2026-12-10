CREATE TABLE IF NOT EXISTS "road_snap_chunks" (
	"key" varchar(64) PRIMARY KEY NOT NULL,
	"vertices" text NOT NULL,
	"anchors" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "road_snap_usage" (
	"month" varchar(7) PRIMARY KEY NOT NULL,
	"requests" integer DEFAULT 0 NOT NULL
);
