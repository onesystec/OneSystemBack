CREATE TABLE IF NOT EXISTS "vehicle_share_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
	"vehicle_id" uuid NOT NULL REFERENCES "vehicles"("id") ON DELETE cascade,
	"token_hash" varchar(64) NOT NULL,
	"created_by" uuid REFERENCES "users"("id") ON DELETE cascade,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "vehicle_share_links_token_idx" ON "vehicle_share_links" ("token_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_share_links_vehicle_idx" ON "vehicle_share_links" ("vehicle_id");
