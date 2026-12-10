/**
 * What an API key may read. The owner/admin ticks these when creating the key; a key never gets more than what is ticked.
 * - vehicles: the vehicles, their positions and events, and the driving style (everything the /v1 API offered before scopes existed).
 * - tolls: the locations of the toll stations (GET /v1/tolls).
 * - speed_cameras: the locations of the fixed speed cameras (GET /v1/speed-cameras).
 */
export const API_KEY_SCOPES = ["vehicles", "tolls", "speed_cameras"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** What a key created before scopes existed (or without choosing) can read: what it always could. */
export const DEFAULT_API_KEY_SCOPES: readonly ApiKeyScope[] = ["vehicles"];

export function isApiKeyScope(value: string): value is ApiKeyScope {
  return (API_KEY_SCOPES as readonly string[]).includes(value);
}

/** Keeps only known scopes, without repeats, in catalog order. */
export function sanitizeApiKeyScopes(scopes: readonly string[]): ApiKeyScope[] {
  const wanted = new Set(scopes);
  return API_KEY_SCOPES.filter((scope) => wanted.has(scope));
}

/**
 * The scope a request path needs. null = any key may call it (it only says what the key itself can do). Everything that is not
 * tolls or speed cameras — the /v1 vehicle reads and the legacy vehicle reads — is the "vehicles" scope.
 */
export function scopeForApiPath(path: string): ApiKeyScope | null {
  const clean = path.split("?")[0]!.replace(/\/+$/, "");
  if (clean === "/v1/key") return null;
  if (clean === "/v1/tolls") return "tolls";
  if (clean === "/v1/speed-cameras") return "speed_cameras";
  return "vehicles";
}
