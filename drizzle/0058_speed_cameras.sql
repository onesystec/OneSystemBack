CREATE TABLE IF NOT EXISTS "speed_cameras" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"osm_key" varchar(30) NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"maxspeed" integer,
	"name" varchar(150),
	CONSTRAINT "speed_cameras_osm_key_unique" UNIQUE("osm_key")
);
