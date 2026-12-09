import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** A phone confirmed by email once signs in with fingerprint/face; at most three per account; the Google Play demo account is exempt. */
vi.mock("../../src/db/client.js", async () => {
  const schema = await import("../../src/db/schema/index.js");
  const pg = new PGlite();
  return { db: drizzle(pg, { schema }), pool: {}, __pg: pg };
});
const mail = vi.hoisted(() => ({ available: true, sent: [] as Array<{ to: string; code: string }> }));
vi.mock("../../src/services/email.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/email.service.js")>()),
  canEmailLoginCodes: () => mail.available,
  sendLoginCodeEmail: async (to: string, code: string) => {
    mail.sent.push({ to, code });
    return true;
  },
}));
vi.mock("../../src/services/platformAlerts.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/platformAlerts.service.js")>()),
  recordLoginFailure: vi.fn(async () => undefined),
}));

const clientModule = (await import("../../src/db/client.js")) as unknown as { db: ReturnType<typeof drizzle>; __pg: PGlite };
const { buildApp } = await import("../../src/api/app.js");
const { hashPassword } = await import("../../src/services/auth.service.js");
const { resetLoginLimits, resetSecondFactorLimits, resetDeviceLoginLimits } = await import("../../src/api/middlewares/loginRateLimit.js");
const sessions = await import("../../src/services/userSession.service.js");
const devices = await import("../../src/services/trustedDevice.service.js");
const { DEMO_EMAIL } = await import("../../src/services/demoCompany.service.js");
const schema = await import("../../src/db/schema/index.js");
const { eq } = await import("drizzle-orm");
const { db } = clientModule;

const PASSWORD = "a-long-password-1";
let app: Awaited<ReturnType<typeof buildApp>>;
let orgId: string;
let counter = 0;

beforeAll(async () => {
  await clientModule.__pg.exec(`
    CREATE TYPE user_role AS ENUM ('owner', 'admin', 'manager', 'viewer');
    CREATE TABLE organizations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name varchar(200) NOT NULL, logo text, plan varchar(50) NOT NULL DEFAULT 'free', settings jsonb NOT NULL DEFAULT '{}', modules text[], logo_tag text, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, name varchar(100) NOT NULL DEFAULT '', email varchar(255) NOT NULL UNIQUE, password_hash varchar(255) NOT NULL, role user_role NOT NULL DEFAULT 'viewer', parent_user_id uuid, allowed_area varchar(50), logo text, modules text[], language varchar(5) NOT NULL DEFAULT 'es', totp_secret_enc text, totp_enabled_at timestamptz, totp_last_step integer, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE user_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, refresh_hash varchar(64) NOT NULL, previous_hash varchar(64), rotated_at timestamptz, client varchar(10) NOT NULL DEFAULT 'web', mfa boolean NOT NULL DEFAULT false, device varchar(120) NOT NULL DEFAULT '', ip varchar(45), created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, absolute_expires_at timestamptz NOT NULL, revoked_at timestamptz);
    CREATE TABLE trusted_devices (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, secret_hash varchar(64) NOT NULL, label varchar(120) NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(), last_used_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz);
    CREATE TABLE user_recovery_codes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash varchar(64) NOT NULL, used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE user_email_codes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash varchar(64) NOT NULL, attempts integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, consumed_at timestamptz);
  `);
  const [org] = await db.insert(schema.organizations).values({ name: "Gamonal" }).returning();
  orgId = org!.id;
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await clientModule.__pg.close();
});
beforeEach(() => {
  resetLoginLimits();
  resetSecondFactorLimits();
  resetDeviceLoginLimits();
  sessions.forgetRevokedSessions();
  mail.available = true;
  mail.sent.length = 0;
});

const passwordHash = await hashPassword(PASSWORD);
async function makeUser(role: "owner" | "admin" | "manager" | "viewer", email?: string) {
  const [user] = await db.insert(schema.users).values({ orgId, email: email ?? `${role}${++counter}@x.it`, passwordHash, role }).returning();
  return user!;
}
const post = (url: string, payload: unknown, headers: Record<string, string> = {}) => app.inject({ method: "POST", url, payload: payload as object, headers, remoteAddress: "10.0.0.1" });
const bearer = (token: string) => ({ authorization: `Bearer ${token}`, "user-agent": "OneTrack Android" });
const phoneLogin = (email: string) => post("/auth/login", { email, password: PASSWORD, client: "app" });
const lastCode = () => mail.sent[mail.sent.length - 1]!.code;

/** A phone's first sign-in: password, then the email code. */
async function signInWithEmail(email: string): Promise<{ token: string; refreshToken: string }> {
  await db.delete(schema.userEmailCodes); // the 30-second cooldown between codes would otherwise reuse a spent one
  const first = (await phoneLogin(email)).json();
  expect(first).toMatchObject({ mfaRequired: true, method: "email" });
  const done = await post("/auth/login/email", { mfaToken: first.mfaToken, code: lastCode() });
  expect(done.statusCode).toBe(200);
  return done.json();
}
async function enroll(token: string) {
  return post("/auth/device/enroll", {}, bearer(token));
}

describe("a new phone confirms by email, whatever the role", () => {
  it("asks a manager and a viewer for the email code on the phone app (they had only the password before)", async () => {
    for (const role of ["manager", "viewer"] as const) {
      const user = await makeUser(role);
      expect((await phoneLogin(user.email)).json()).toMatchObject({ mfaRequired: true, method: "email" });
    }
    expect(mail.sent).toHaveLength(2);
  });

  it("leaves the website as it was: a viewer still enters with just the password", async () => {
    const viewer = await makeUser("viewer");
    const res = await post("/auth/login", { email: viewer.email, password: PASSWORD, client: "web" });
    expect(res.json()).toHaveProperty("token");
    expect(mail.sent).toHaveLength(0);
  });

  it("does not ask the Google Play demo account (the reviewers cannot read a mailbox)", async () => {
    const demo = await makeUser("viewer", DEMO_EMAIL);
    expect((await phoneLogin(demo.email)).json()).toHaveProperty("token");
    expect(mail.sent).toHaveLength(0);
  });

  it("falls back to the old behaviour when email can't be used at all", async () => {
    mail.available = false;
    const viewer = await makeUser("viewer");
    expect((await phoneLogin(viewer.email)).json()).toHaveProperty("token");
  });
});

describe("registering a phone for fingerprint / face", () => {
  it("refuses a session that did not confirm the email, and the website's sessions", async () => {
    const viewer = await makeUser("viewer");
    const web = (await post("/auth/login", { email: viewer.email, password: PASSWORD, client: "web" })).json() as { token: string };
    expect((await enroll(web.token)).statusCode).toBe(403);
    const demo = await makeUser("viewer", `demo-${++counter}@x.it`);
    // an app session that skipped the email (as if opened before the rule) is not trusted either
    const { session } = await sessions.createSession({ userId: demo.id, client: "app", mfa: false });
    const token = app.jwt.sign({ userId: demo.id, orgId, role: "viewer", allowedArea: null, sid: session.id });
    expect((await enroll(token)).statusCode).toBe(403);
  });

  it("registers after the email was confirmed, and the phone then signs in with its id and secret alone", async () => {
    const user = await makeUser("viewer");
    const first = await signInWithEmail(user.email);
    const reg = await enroll(first.token);
    expect(reg.statusCode).toBe(200);
    const { deviceId, secret } = reg.json() as { deviceId: string; secret: string };

    const again = await post("/auth/device/login", { deviceId, secret });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toHaveProperty("refreshToken");
    expect(mail.sent).toHaveLength(1); // only the first sign-in sent an email
    const list = await sessions.listUserSessions(user.id);
    expect(list.every((s) => s.mfa && s.client === "app")).toBe(true);
  });

  it("refuses a wrong secret, an unknown id and a removed phone with the same answer", async () => {
    const user = await makeUser("viewer");
    const { deviceId, secret } = (await enroll((await signInWithEmail(user.email)).token)).json() as { deviceId: string; secret: string };
    expect((await post("/auth/device/login", { deviceId, secret: "x".repeat(43) })).statusCode).toBe(401);
    expect((await post("/auth/device/login", { deviceId: "00000000-0000-4000-8000-000000000000", secret })).statusCode).toBe(401);
    const auth = bearer((await signInWithEmail(user.email)).token);
    expect((await app.inject({ method: "DELETE", url: `/auth/devices/${deviceId}`, headers: auth })).statusCode).toBe(204);
    expect((await post("/auth/device/login", { deviceId, secret })).statusCode).toBe(401);
  });

  it("allows three phones per account; the fourth must keep confirming by email", async () => {
    const user = await makeUser("admin");
    for (let i = 0; i < devices.MAX_TRUSTED_DEVICES; i++) {
      expect((await enroll((await signInWithEmail(user.email)).token)).statusCode).toBe(200);
    }
    const fourth = await enroll((await signInWithEmail(user.email)).token);
    expect(fourth.statusCode).toBe(409);
    expect(fourth.json()).toMatchObject({ error: "device_limit", max: 3 });
    // and the fourth phone's next sign-in still asks for the email code
    expect((await phoneLogin(user.email)).json()).toMatchObject({ method: "email" });
  });

  it("frees a place when a phone is removed, and lists them", async () => {
    const user = await makeUser("viewer");
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(((await enroll((await signInWithEmail(user.email)).token)).json() as { deviceId: string }).deviceId);
    const auth = bearer((await signInWithEmail(user.email)).token);
    const list = (await app.inject({ method: "GET", url: "/auth/devices", headers: auth })).json() as { max: number; devices: Array<{ id: string }> };
    expect(list.max).toBe(3);
    expect(list.devices.map((d) => d.id).sort()).toEqual([...ids].sort());
    await app.inject({ method: "DELETE", url: `/auth/devices/${ids[0]}`, headers: auth });
    expect((await enroll(auth.authorization.slice(7))).statusCode).toBe(200);
  });

  it("lets a phone replace its own registration instead of taking another place", async () => {
    const user = await makeUser("viewer");
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(((await enroll((await signInWithEmail(user.email)).token)).json() as { deviceId: string }).deviceId);
    const token = (await signInWithEmail(user.email)).token;
    const again = await post("/auth/device/enroll", { replaces: ids[0] }, bearer(token));
    expect(again.statusCode).toBe(200);
    expect((await devices.listTrustedDevices(user.id)).map((d) => d.id)).not.toContain(ids[0]);
    // and it cannot be used to remove somebody else's phone
    const other = await makeUser("viewer");
    const theirs = ((await enroll((await signInWithEmail(other.email)).token)).json() as { deviceId: string }).deviceId;
    await post("/auth/device/enroll", { replaces: theirs }, bearer((await signInWithEmail(user.email)).token));
    expect((await devices.listTrustedDevices(other.id)).map((d) => d.id)).toContain(theirs);
  });

  it("does not let one person remove another's phone", async () => {
    const owner = await makeUser("viewer");
    const { deviceId } = (await enroll((await signInWithEmail(owner.email)).token)).json() as { deviceId: string };
    const stranger = await makeUser("viewer");
    const auth = bearer((await signInWithEmail(stranger.email)).token);
    expect((await app.inject({ method: "DELETE", url: `/auth/devices/${deviceId}`, headers: auth })).statusCode).toBe(404);
  });

  it("stops trusting a phone that has not been used for months", async () => {
    const user = await makeUser("viewer");
    const { deviceId, secret } = (await enroll((await signInWithEmail(user.email)).token)).json() as { deviceId: string; secret: string };
    const longAgo = new Date(Date.now() - devices.TRUSTED_DEVICE_IDLE_MS - 86_400_000);
    await db.update(schema.trustedDevices).set({ lastUsedAt: longAgo }).where(eq(schema.trustedDevices.id, deviceId));
    expect((await post("/auth/device/login", { deviceId, secret })).statusCode).toBe(401);
  });

  it("asks for the email again on every phone when the account somehow has more than three", async () => {
    const user = await makeUser("viewer");
    const first = (await enroll((await signInWithEmail(user.email)).token)).json() as { deviceId: string; secret: string };
    for (let i = 0; i < 3; i++) await db.insert(schema.trustedDevices).values({ userId: user.id, secretHash: "0".repeat(64) });
    expect((await post("/auth/device/login", first)).statusCode).toBe(401);
  });

  it("forgets every phone when the password changes", async () => {
    const user = await makeUser("viewer");
    const session = await signInWithEmail(user.email);
    const { deviceId, secret } = (await enroll(session.token)).json() as { deviceId: string; secret: string };
    const changed = await app.inject({ method: "PATCH", url: `/users/${user.id}/password`, headers: bearer(session.token), payload: { password: "a-brand-new-password" } });
    expect(changed.statusCode).toBe(204);
    expect((await post("/auth/device/login", { deviceId, secret })).statusCode).toBe(401);
  });
});
