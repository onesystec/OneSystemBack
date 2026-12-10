/**
 * One-off (re-runnable) import of Italy's fixed speed cameras from OpenStreetMap into `speed_cameras`.
 * The app never calls Overpass at runtime — this is the only place that does.
 *
 * Usage: DATABASE_URL=postgres://... npm run seed:speedcams
 * Data © OpenStreetMap contributors (ODbL).
 */
import pg from "pg";
import { roadOfCamera, type CameraRoad, type OsmWay } from "../src/services/speedCameraRoad.js";

const OVERPASS_URL = "https://overpass-api.de/api/interpreter";

interface OsmNode {
  id: number;
  lat: number;
  lon: number;
  tags: Record<string, string>;
}

async function overpass<T>(query: string): Promise<T[]> {
  // The public Overpass servers are shared and sometimes answer 429/502/504 under load.
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(OVERPASS_URL, {
      method: "POST",
      headers: { "User-Agent": "OneSystem-speedcam-seed/1.0", Accept: "application/json" },
      body: new URLSearchParams({ data: query }),
    });
    if (res.ok) return ((await res.json()) as { elements: T[] }).elements;
    if (attempt === 5) throw new Error(`Overpass request failed: HTTP ${res.status}`);
    console.log(`Overpass HTTP ${res.status}, retrying (${attempt}/4)...`);
    await new Promise((resolve) => setTimeout(resolve, attempt * 15_000));
  }
}

// Red-light cameras carry the same highway=speed_camera tag; they enforce the signal, not the speed.
const NOT_SPEED = new Set(["traffic_signals", "red_light_camera"]);

function parseMaxspeed(raw: string | undefined): number | null {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 10 && n <= 200 ? n : null;
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");

  const all = await overpass<OsmNode>(
    '[out:json][timeout:180];area["ISO3166-1"="IT"]->.it;' +
      '(node["highway"="speed_camera"](area.it);node["enforcement"~"^(maxspeed|average_speed)$"](area.it););out body;',
  );
  const nodes = all.filter((n) => !NOT_SPEED.has(n.tags.enforcement ?? ""));
  console.log(`${all.length} OSM nodes -> ${nodes.length} speed cameras`);

  // The roads beside the cameras: with them, a camera knows which way its traffic goes (see src/services/speedCameraRoad.ts).
  const ways = await overpass<OsmWay>(
    '[out:json][timeout:300];area["ISO3166-1"="IT"]->.it;' +
      '(node["highway"="speed_camera"](area.it);node["enforcement"~"^(maxspeed|average_speed)$"](area.it);)->.c;' +
      'way(around.c:30)["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential)(_link)?$"];out geom;',
  );
  const waysByCell = new Map<string, OsmWay[]>();
  for (const way of ways) {
    for (const g of way.geometry) {
      const key = `${Math.floor(g.lat * 100)}:${Math.floor(g.lon * 100)}`;
      const bucket = waysByCell.get(key);
      if (!bucket) waysByCell.set(key, [way]);
      else if (bucket[bucket.length - 1] !== way) bucket.push(way);
    }
  }
  const roads: Array<CameraRoad | null> = nodes.map((n) => {
    const near = new Set<OsmWay>();
    for (const dLat of [-1, 0, 1]) {
      for (const dLon of [-1, 0, 1]) {
        for (const way of waysByCell.get(`${Math.floor(n.lat * 100) + dLat}:${Math.floor(n.lon * 100) + dLon}`) ?? []) near.add(way);
      }
    }
    return roadOfCamera({ id: n.id, lat: n.lat, lon: n.lon, maxspeed: parseMaxspeed(n.tags.maxspeed) }, [...near]);
  });
  console.log(`${ways.length} ways around the cameras -> a road for ${roads.filter(Boolean).length} of ${nodes.length}`);

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO speed_cameras (osm_key, lat, lng, maxspeed, name, heading, oneway)
       SELECT k, la, ln, m, n, h, o
       FROM unnest($1::text[], $2::float8[], $3::float8[], $4::int[], $5::text[], $6::int[], $7::boolean[]) AS t(k, la, ln, m, n, h, o)
       ON CONFLICT (osm_key) DO UPDATE
         SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, maxspeed = EXCLUDED.maxspeed, name = EXCLUDED.name,
             heading = EXCLUDED.heading, oneway = EXCLUDED.oneway`,
      [
        nodes.map((n) => String(n.id)),
        nodes.map((n) => n.lat),
        nodes.map((n) => n.lon),
        nodes.map((n) => parseMaxspeed(n.tags.maxspeed)),
        nodes.map((n) => n.tags.name?.trim().slice(0, 150) || null),
        roads.map((r) => r?.heading ?? null),
        roads.map((r) => r?.oneway ?? null),
      ],
    );
    // Nothing references a camera, so the ones that disappeared from OSM can simply go.
    const removed = await client.query(`DELETE FROM speed_cameras WHERE osm_key <> ALL($1::text[])`, [
      nodes.map((n) => String(n.id)),
    ]);
    await client.query("COMMIT");
    console.log(`Upserted ${nodes.length} cameras, removed ${removed.rowCount ?? 0} stale ones.`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
