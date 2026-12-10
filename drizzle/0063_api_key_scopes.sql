ALTER TABLE "api_keys" ADD COLUMN "scopes" text[] DEFAULT '{vehicles}' NOT NULL;
