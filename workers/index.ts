interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
}

interface SessionRow {
  session_id: string;
  user_id: string;
  username: string;
  full_name: string;
  is_platform_owner: number;
  active_school_id: string | null;
  expires_at: string;
  revoked_at: string | null;
  role: string;
}

interface UserDbRow {
  id: string;
  username: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  password_hash: string;
  must_change_password: number;
  is_platform_owner: number;
  status: string;
  school_id: string;
  role: string;
}

const INITIAL_SUPER_ADMIN_SCHOOL = "comfort-private-school";
const INITIAL_SUPER_ADMIN_USERNAME = "superadmin";
const PBKDF2_ITERATIONS = 100000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

const WEAK_PINS = new Set([
  "000000", "111111", "222222", "333333", "444444", "555555",
  "666666", "777777", "888888", "999999", "123456", "654321",
]);

const STUDENT_LIST_ROLES = new Set([
  "TenantAdmin",
  "HeadTeacher",
  "Teacher",
  "Bursar",
  "Admissions",
]);

const USER_MANAGER_ROLES = new Set([
  "TenantAdmin",
  "HeadTeacher",
  "PlatformOwner",
]);

const ASSIGNABLE_ROLES = new Set([
  "TenantAdmin",
  "HeadTeacher",
  "Teacher",
  "Bursar",
  "Admissions",
  "Student",
  "Parent",
]);

function isInitialSuperAdmin(schoolId: string, username: string): boolean {
  return (
    schoolId.trim().toLowerCase() === INITIAL_SUPER_ADMIN_SCHOOL &&
    username.trim().toLowerCase() === INITIAL_SUPER_ADMIN_USERNAME
  );
}

function nowIso(): string {
  return new Date().toISOString();
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function randomHex(byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    key,
    256
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(
    new Uint8Array(bits)
  )}`;
}

async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash.startsWith("pbkdf2$")) {
    return false;
  }
  const parts = storedHash.split("$");
  if (parts.length !== 4) return false;
  const iterations = parseInt(parts[1], 10);
  if (!Number.isFinite(iterations) || iterations < 10000 || iterations > 500000) {
    return false;
  }
  const salt = base64ToBytes(parts[2]);
  const expected = base64ToBytes(parts[3]);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    expected.length * 8
  );
  return timingSafeEqualBytes(new Uint8Array(bits), expected);
}

function extractToken(request: Request): string | null {
  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    return token.length > 0 ? token : null;
  }

  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(";")) {
    const [rawKey, ...rawValue] = part.trim().split("=");
    if (rawKey === "session_token") {
      const value = rawValue.join("=").trim();
      return value.length > 0 ? decodeURIComponent(value) : null;
    }
  }

  return null;
}

function generateRecoveryCodes(): string[] {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from({ length: 6 }, () => {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    let code = "";
    for (let i = 0; i < 8; i++) {
      if (i === 4) code += "-";
      code += chars[bytes[i] % chars.length];
    }
    return code;
  });
}

function slugifySchoolId(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  return base || `school-${Date.now()}`;
}

async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

async function writeAudit(
  env: Env,
  params: {
    schoolId: string | null;
    actorId: string | null;
    actorName: string;
    action: string;
    entityType?: string;
    entityId?: string;
    details: string;
    request?: Request;
  }
): Promise<void> {
  const ip = params.request?.headers.get("CF-Connecting-IP") || null;
  await env.DB.prepare(
    `INSERT INTO audit_logs (id, school_id, actor_id, actor_name, action, entity_type, entity_id, details, ip_address, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      crypto.randomUUID(),
      params.schoolId,
      params.actorId,
      params.actorName,
      params.action,
      params.entityType || null,
      params.entityId || null,
      params.details,
      ip,
      nowIso()
    )
    .run();
}

async function getAuthenticatedSession(
  request: Request,
  env: Env
): Promise<SessionRow | null> {
  const token = extractToken(request);
  if (!token) return null;

  const tokenHash = await sha256Hex(token);
  const session = await env.DB.prepare(
    `SELECT s.id AS session_id, s.user_id, u.username, u.full_name, u.is_platform_owner,
            s.active_school_id, s.expires_at, s.revoked_at,
            COALESCE(m.role, CASE WHEN u.is_platform_owner = 1 THEN 'PlatformOwner' ELSE '' END) AS role
     FROM user_sessions s
     INNER JOIN users u ON u.id = s.user_id AND u.deleted_at IS NULL AND u.status = 'Active'
     LEFT JOIN user_school_memberships m
       ON m.user_id = s.user_id
      AND m.school_id = s.active_school_id
      AND m.is_active = 1
      AND m.deleted_at IS NULL
     WHERE s.token_hash = ?
       AND s.revoked_at IS NULL
     LIMIT 1`
  )
    .bind(tokenHash)
    .first<SessionRow>();

  if (!session) return null;
  if (Date.parse(session.expires_at) <= Date.now()) return null;
  if (!session.role) return null;

  if (session.is_platform_owner === 1) {
    session.role = "PlatformOwner";
  }

  return session;
}

async function createSession(
  env: Env,
  userId: string,
  schoolId: string | null,
  request: Request
): Promise<{ token: string; expiresAt: number }> {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const expiresAtMs = Date.now() + SESSION_TTL_MS;
  const expiresAtIso = new Date(expiresAtMs).toISOString();
  const ip = request.headers.get("CF-Connecting-IP") || null;
  const ua = (request.headers.get("User-Agent") || "").slice(0, 240);

  await env.DB.prepare(
    `INSERT INTO user_sessions (id, user_id, active_school_id, token_hash, mfa_verified, ip_address, user_agent, expires_at, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), userId, schoolId, tokenHash, ip, ua, expiresAtIso, nowIso())
    .run();

  return { token, expiresAt: expiresAtMs };
}

function effectiveRole(row: { is_platform_owner: number; role: string }): string {
  return row.is_platform_owner === 1 ? "PlatformOwner" : row.role;
}

function sanitizeSchoolRow(s: Record<string, unknown>) {
  return {
    id: s.id,
    name: s.name,
    motto: s.motto || "",
    logo: s.logo_url || "/pwa-512x512.png",
    phone: s.phone || "",
    email: s.email || "",
    website: s.website || undefined,
    level: s.level,
    ownership: s.ownership,
    status: s.status,
    currency: s.currency_code || "USD",
    address: s.physical_address || "",
    createdAt: s.created_at,
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    try {
      // -------------------------------------------------------------
      // HEALTH CHECK
      // -------------------------------------------------------------
      if (url.pathname === "/api/health" && request.method === "GET") {
        const row = await env.DB.prepare("SELECT 1 AS ok").first();
        return Response.json({ status: "ok", db: row });
      }

      // -------------------------------------------------------------
      // REGISTER SCHOOL (+ initial TenantAdmin or bootstrap SuperAdmin)
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/register-school" && request.method === "POST") {
        const body = await readJson<{
          schoolId?: string;
          schoolName?: string;
          motto?: string;
          address?: string;
          phone?: string;
          email?: string;
          website?: string;
          level?: string;
          ownership?: string;
          currency?: string;
          adminName?: string;
          adminUsername?: string;
          adminPhone?: string;
          adminEmail?: string;
          adminPin?: string;
        }>(request);

        if (!body || !body.schoolName?.trim() || !body.adminName?.trim() || !body.adminUsername?.trim() || !body.adminPin) {
          return Response.json({ error: "Please complete all required school and administrator fields." }, { status: 400 });
        }

        const adminPin = body.adminPin;
        if (adminPin.length < 6) {
          return Response.json({ error: "PIN/password must be at least 6 characters (12+ recommended)." }, { status: 400 });
        }
        if (WEAK_PINS.has(adminPin)) {
          return Response.json({ error: "That PIN is too easy to guess. Choose a stronger PIN or password." }, { status: 400 });
        }

        const allowedLevels = new Set(["ECD", "Primary", "Secondary", "Tertiary", "Combined"]);
        const allowedOwnership = new Set(["Government", "Council", "Mission", "Private", "Other"]);
        const level = allowedLevels.has(body.level || "") ? body.level! : "Combined";
        const ownership = allowedOwnership.has(body.ownership || "") ? body.ownership! : "Private";

        const requestedSlug = body.schoolId?.trim() ? slugifySchoolId(body.schoolId) : slugifySchoolId(body.schoolName);
        const existingSchool = await env.DB.prepare("SELECT id FROM schools WHERE id = ? LIMIT 1")
          .bind(requestedSlug)
          .first<{ id: string }>();

        const adminUsername = body.adminUsername.trim().toLowerCase().replace(/\s+/g, "");
        if (adminUsername.length < 3) {
          return Response.json({ error: "Admin username must be at least 3 characters." }, { status: 400 });
        }

        let schoolId = requestedSlug;
        if (existingSchool) {
          if (isInitialSuperAdmin(requestedSlug, adminUsername)) {
            return Response.json(
              { error: "This initial Super Admin school code is already registered. Please sign in instead." },
              { status: 409 }
            );
          }
          schoolId = `${requestedSlug}-${Math.floor(100 + Math.random() * 900)}`;
        }

        const existingUser = await env.DB.prepare("SELECT id FROM users WHERE LOWER(username) = ? LIMIT 1")
          .bind(adminUsername)
          .first<{ id: string }>();

        if (existingUser) {
          return Response.json(
            { error: `Username "${adminUsername}" is already taken. Please choose a different username.` },
            { status: 409 }
          );
        }

        const isBootstrap = isInitialSuperAdmin(schoolId, adminUsername);
        const status = isBootstrap ? "Approved" : "Pending";
        const isPlatformOwner = isBootstrap ? 1 : 0;
        const userId = crypto.randomUUID();
        const passwordHash = await hashPassword(adminPin);
        const ts = nowIso();
        const currency = (body.currency || "USD").trim().toUpperCase().slice(0, 8);
        const recoveryCodes = generateRecoveryCodes();

        await env.DB.prepare(
          `INSERT INTO schools (id, name, motto, logo_url, phone, email, website, physical_address, level, ownership, status, currency_code, approved_at, created_at, updated_at, version)
           VALUES (?, ?, ?, '/pwa-512x512.png', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
        )
          .bind(
            schoolId,
            body.schoolName.trim(),
            (body.motto || "Excellence in Education").trim(),
            (body.phone || "").trim(),
            (body.email || "").trim(),
            body.website?.trim() || null,
            (body.address || "").trim(),
            level,
            ownership,
            status,
            currency,
            isBootstrap ? ts : null,
            ts,
            ts
          )
          .run();

        await env.DB.prepare(
          `INSERT INTO school_settings (id, school_id, system_mode, currency_code, public_contact_address, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
        )
          .bind(crypto.randomUUID(), schoolId, level, currency, (body.address || "").trim(), ts, ts)
          .run();

        await env.DB.prepare(
          `INSERT INTO users (id, username, full_name, email, phone, password_hash, must_change_password, is_platform_owner, status, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'Active', ?, ?, 1)`
        )
          .bind(
            userId,
            adminUsername,
            body.adminName.trim(),
            (body.adminEmail || body.email || "").trim() || null,
            (body.adminPhone || body.phone || "").trim() || null,
            passwordHash,
            isPlatformOwner,
            ts,
            ts
          )
          .run();

        await env.DB.prepare(
          `INSERT INTO user_school_memberships (id, school_id, user_id, role, is_active, created_at, updated_at, version)
           VALUES (?, ?, ?, 'TenantAdmin', 1, ?, ?, 1)`
        )
          .bind(crypto.randomUUID(), schoolId, userId, ts, ts)
          .run();

        for (const code of recoveryCodes) {
          const codeHash = await sha256Hex(code);
          await env.DB.prepare(
            `INSERT INTO recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)`
          )
            .bind(crypto.randomUUID(), userId, codeHash, ts)
            .run();
        }

        await writeAudit(env, {
          schoolId,
          actorId: userId,
          actorName: body.adminName.trim(),
          action: isBootstrap ? "INITIAL_SUPER_ADMIN_REGISTERED" : "SCHOOL_REGISTERED",
          entityType: "school",
          entityId: schoolId,
          details: isBootstrap
            ? `Registered initial Super Admin account for "${body.schoolName.trim()}" (${schoolId}).`
            : `Registered "${body.schoolName.trim()}" (${level}, ${ownership}) with Pending approval status.`,
          request,
        });

        return Response.json(
          {
            school: {
              id: schoolId,
              name: body.schoolName.trim(),
              motto: (body.motto || "Excellence in Education").trim(),
              logo: "/pwa-512x512.png",
              phone: (body.phone || "").trim(),
              email: (body.email || "").trim(),
              website: body.website?.trim() || undefined,
              level,
              ownership,
              status,
              currency,
              address: (body.address || "").trim(),
              createdAt: ts,
            },
            user: {
              id: userId,
              schoolId,
              username: adminUsername,
              fullName: body.adminName.trim(),
              role: isBootstrap ? "PlatformOwner" : "TenantAdmin",
              mustChangePin: false,
              isPlatformOwner: isBootstrap,
              email: (body.adminEmail || body.email || "").trim() || undefined,
              phone: (body.adminPhone || body.phone || "").trim() || undefined,
            },
            recoveryCodes,
            requiresApproval: !isBootstrap,
          },
          { status: 201 }
        );
      }

      // -------------------------------------------------------------
      // LOGIN
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/login" && request.method === "POST") {
        const body = await readJson<{
          schoolCode?: string;
          username?: string;
          pin?: string;
        }>(request);

        const schoolCode = (body?.schoolCode || "").trim().toLowerCase();
        const username = (body?.username || "").trim().toLowerCase();
        const pin = body?.pin || "";

        if (!schoolCode || !username || !pin) {
          return Response.json(
            { error: "School code, username, and PIN/password are required." },
            { status: 400 }
          );
        }

        const userRow = await env.DB.prepare(
          `SELECT u.id, u.username, u.full_name, u.email, u.phone, u.password_hash,
                  u.must_change_password, u.is_platform_owner, u.status,
                  m.school_id, m.role
           FROM users u
           LEFT JOIN user_school_memberships m
             ON m.user_id = u.id
            AND LOWER(m.school_id) = ?
            AND m.is_active = 1
            AND m.deleted_at IS NULL
           WHERE LOWER(u.username) = ?
             AND u.deleted_at IS NULL
           LIMIT 1`
        )
          .bind(schoolCode, username)
          .first<UserDbRow>();

        if (!userRow || userRow.status !== "Active") {
          return Response.json(
            { error: "Invalid school code, username, or PIN/password. Please try again." },
            { status: 401 }
          );
        }

        const passwordOk = await verifyPassword(pin, userRow.password_hash);
        if (!passwordOk) {
          return Response.json(
            { error: "Invalid school code, username, or PIN/password. Please try again." },
            { status: 401 }
          );
        }

        const isBootstrap = isInitialSuperAdmin(schoolCode, userRow.username);
        const hasPlatformOwner = userRow.is_platform_owner === 1 || isBootstrap;

        if (!hasPlatformOwner && !userRow.school_id) {
          return Response.json(
            { error: "Invalid school code, username, or PIN/password. Please try again." },
            { status: 401 }
          );
        }

        // Resolve target school (PlatformOwner can sign in with any school code)
        const targetSchoolId = userRow.school_id || schoolCode;
        const schoolRow = await env.DB.prepare(
          `SELECT * FROM schools WHERE LOWER(id) = ? AND deleted_at IS NULL LIMIT 1`
        )
          .bind(targetSchoolId.toLowerCase())
          .first<Record<string, unknown>>();

        if (!hasPlatformOwner) {
          if (!schoolRow) {
            return Response.json({ error: "The selected school account could not be found." }, { status: 404 });
          }
          if (schoolRow.status === "Pending") {
            return Response.json(
              { error: `"${schoolRow.name}" is still Pending approval by the Platform Owner. Please wait for approval before signing in.` },
              { status: 403 }
            );
          }
          if (schoolRow.status === "Suspended") {
            return Response.json(
              { error: `"${schoolRow.name}" is currently suspended. Contact the Platform Owner for assistance.` },
              { status: 403 }
            );
          }
        } else if (isBootstrap && userRow.is_platform_owner !== 1) {
          await env.DB.prepare(
            `UPDATE users SET is_platform_owner = 1, updated_at = ?, version = version + 1 WHERE id = ?`
          )
            .bind(nowIso(), userRow.id)
            .run();
          userRow.is_platform_owner = 1;
          await writeAudit(env, {
            schoolId: (schoolRow?.id as string) || targetSchoolId,
            actorId: userRow.id,
            actorName: userRow.full_name,
            action: "INITIAL_SUPER_ADMIN_ACTIVATED",
            details: `Activated initial Super Admin access for "${userRow.username}".`,
            request,
          });
        }

        const resolvedSchoolId = (schoolRow?.id as string) || targetSchoolId;
        await env.DB.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`)
          .bind(nowIso(), userRow.id)
          .run();

        const { token, expiresAt } = await createSession(env, userRow.id, resolvedSchoolId, request);
        const role = effectiveRole(userRow);

        return Response.json({
          token,
          expiresAt,
          user: {
            id: userRow.id,
            schoolId: resolvedSchoolId,
            username: userRow.username,
            fullName: userRow.full_name,
            email: userRow.email || undefined,
            phone: userRow.phone || undefined,
            role,
            mustChangePin: userRow.must_change_password === 1,
            isPlatformOwner: userRow.is_platform_owner === 1,
          },
          school: schoolRow ? sanitizeSchoolRow(schoolRow) : null,
        });
      }

      // -------------------------------------------------------------
      // LOGOUT
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/logout" && request.method === "POST") {
        const token = extractToken(request);
        if (token) {
          const tokenHash = await sha256Hex(token);
          await env.DB.prepare(
            `UPDATE user_sessions SET revoked_at = ? WHERE token_hash = ?`
          )
            .bind(nowIso(), tokenHash)
            .run();
        }
        return Response.json({ ok: true });
      }

      // -------------------------------------------------------------
      // CURRENT SESSION (/api/auth/me)
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/me" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        return Response.json({
          user: {
            id: session.user_id,
            schoolId: session.active_school_id,
            username: session.username,
            fullName: session.full_name,
            role: session.role,
            isPlatformOwner: session.is_platform_owner === 1,
          },
        });
      }

      // -------------------------------------------------------------
      // CHANGE PASSWORD / FIRST-LOGIN PIN REPLACEMENT
      // -------------------------------------------------------------
      if (url.pathname === "/api/auth/change-password" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        const body = await readJson<{ newPin?: string }>(request);
        const newPin = body?.newPin || "";
        if (newPin.length < 6) {
          return Response.json(
            { error: "Your new password or PIN must be at least 6 characters (12+ recommended)." },
            { status: 400 }
          );
        }
        if (WEAK_PINS.has(newPin)) {
          return Response.json(
            { error: "That PIN is too easy to guess. Please choose a stronger password." },
            { status: 400 }
          );
        }

        const newHash = await hashPassword(newPin);
        await env.DB.prepare(
          `UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = ?, version = version + 1 WHERE id = ?`
        )
          .bind(newHash, nowIso(), session.user_id)
          .run();

        await writeAudit(env, {
          schoolId: session.active_school_id,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "PASSWORD_CHANGED",
          entityType: "user",
          entityId: session.user_id,
          details: `User "${session.username}" updated their password.`,
          request,
        });

        return Response.json({ ok: true });
      }

      // -------------------------------------------------------------
      // SCHOOLS (Authenticated read & PlatformOwner status updates)
      // -------------------------------------------------------------
      if (url.pathname === "/api/schools" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        const query =
          session.role === "PlatformOwner"
            ? env.DB.prepare(
                `SELECT * FROM schools WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 200`
              )
            : env.DB.prepare(
                `SELECT * FROM schools WHERE id = ? AND deleted_at IS NULL LIMIT 1`
              ).bind(session.active_school_id);

        const { results } = await query.all<Record<string, unknown>>();
        return Response.json({ schools: results.map(sanitizeSchoolRow) });
      }

      const schoolStatusMatch = url.pathname.match(/^\/api\/schools\/([^/]+)\/status$/);
      if (schoolStatusMatch && request.method === "PATCH") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (session.role !== "PlatformOwner") {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const schoolId = decodeURIComponent(schoolStatusMatch[1]);
        const body = await readJson<{ status?: string }>(request);
        const allowed = new Set(["Pending", "Approved", "Suspended", "Rejected"]);
        if (!body?.status || !allowed.has(body.status)) {
          return Response.json({ error: "Invalid school status." }, { status: 400 });
        }

        const ts = nowIso();
        await env.DB.prepare(
          `UPDATE schools
           SET status = ?, approved_at = CASE WHEN ? = 'Approved' THEN ? ELSE approved_at END,
               approved_by = CASE WHEN ? = 'Approved' THEN ? ELSE approved_by END,
               updated_at = ?, version = version + 1
           WHERE id = ? AND deleted_at IS NULL`
        )
          .bind(body.status, body.status, ts, body.status, session.user_id, ts, schoolId)
          .run();

        await writeAudit(env, {
          schoolId,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "SCHOOL_STATUS_UPDATED",
          entityType: "school",
          entityId: schoolId,
          details: `Updated school "${schoolId}" status to ${body.status}.`,
          request,
        });

        return Response.json({ ok: true, id: schoolId, status: body.status });
      }

      // -------------------------------------------------------------
      // USER MANAGEMENT (RBAC: TenantAdmin, HeadTeacher, PlatformOwner)
      // -------------------------------------------------------------
      if (url.pathname === "/api/users" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const query =
          session.role === "PlatformOwner"
            ? env.DB.prepare(
                `SELECT u.id, u.username, u.full_name, u.email, u.phone,
                        u.must_change_password, u.is_platform_owner, u.status,
                        m.school_id, m.role
                 FROM users u
                 LEFT JOIN user_school_memberships m
                   ON m.user_id = u.id AND m.is_active = 1 AND m.deleted_at IS NULL
                 WHERE u.deleted_at IS NULL
                 ORDER BY u.created_at DESC
                 LIMIT 300`
              )
            : env.DB.prepare(
                `SELECT u.id, u.username, u.full_name, u.email, u.phone,
                        u.must_change_password, u.is_platform_owner, u.status,
                        m.school_id, m.role
                 FROM users u
                 INNER JOIN user_school_memberships m
                   ON m.user_id = u.id AND m.school_id = ? AND m.is_active = 1 AND m.deleted_at IS NULL
                 WHERE u.deleted_at IS NULL
                 ORDER BY u.created_at DESC
                 LIMIT 300`
              ).bind(session.active_school_id);

        const { results } = await query.all<Record<string, unknown>>();
        return Response.json({
          users: results.map((r) => ({
            id: r.id,
            schoolId: r.school_id || session.active_school_id,
            username: r.username,
            fullName: r.full_name,
            email: r.email || undefined,
            phone: r.phone || undefined,
            role: r.is_platform_owner === 1 ? "PlatformOwner" : r.role,
            mustChangePin: r.must_change_password === 1,
          })),
        });
      }

      if (url.pathname === "/api/users" && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const body = await readJson<{
          id?: string;
          schoolId?: string;
          fullName?: string;
          username?: string;
          role?: string;
          email?: string;
          phone?: string;
          tempPin?: string;
        }>(request);

        const fullName = (body?.fullName || "").trim();
        const username = (body?.username || "").trim().toLowerCase().replace(/\s+/g, "");
        const role = body?.role || "Teacher";
        const tempPin = body?.tempPin || "";

        if (!fullName || username.length < 3) {
          return Response.json({ error: "Full name and username (3+ characters) are required." }, { status: 400 });
        }
        if (!ASSIGNABLE_ROLES.has(role)) {
          return Response.json({ error: "Invalid user role." }, { status: 400 });
        }
        if (!/^\d{6}$/.test(tempPin) || WEAK_PINS.has(tempPin)) {
          return Response.json({ error: "Temporary PIN must be a strong 6-digit number." }, { status: 400 });
        }

        // Only PlatformOwner may specify a different schoolId; everyone else is locked to session.active_school_id
        const targetSchoolId =
          session.role === "PlatformOwner" && body?.schoolId?.trim()
            ? body.schoolId.trim().toLowerCase()
            : session.active_school_id;

        if (!targetSchoolId) {
          return Response.json({ error: "Missing active school." }, { status: 400 });
        }

        const existingUser = await env.DB.prepare(
          "SELECT id FROM users WHERE LOWER(username) = ? AND deleted_at IS NULL LIMIT 1"
        )
          .bind(username)
          .first<{ id: string }>();

        if (existingUser) {
          return Response.json({ error: `Username "${username}" is already in use.` }, { status: 409 });
        }

        const userId = body?.id?.trim() || crypto.randomUUID();
        const passwordHash = await hashPassword(tempPin);
        const ts = nowIso();

        await env.DB.prepare(
          `INSERT INTO users (id, username, full_name, email, phone, password_hash, must_change_password, is_platform_owner, status, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, 1, 0, 'Active', ?, ?, 1)`
        )
          .bind(
            userId,
            username,
            fullName,
            body?.email?.trim() || null,
            body?.phone?.trim() || null,
            passwordHash,
            ts,
            ts
          )
          .run();

        await env.DB.prepare(
          `INSERT INTO user_school_memberships (id, school_id, user_id, role, is_active, created_at, updated_at, version)
           VALUES (?, ?, ?, ?, 1, ?, ?, 1)`
        )
          .bind(crypto.randomUUID(), targetSchoolId, userId, role, ts, ts)
          .run();

        await writeAudit(env, {
          schoolId: targetSchoolId,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "USER_CREATED",
          entityType: "user",
          entityId: userId,
          details: `Created user "${username}" with role ${role}. First-login password change required.`,
          request,
        });

        return Response.json(
          {
            user: {
              id: userId,
              schoolId: targetSchoolId,
              username,
              fullName,
              email: body?.email?.trim() || undefined,
              phone: body?.phone?.trim() || undefined,
              role,
              mustChangePin: true,
            },
          },
          { status: 201 }
        );
      }

      const resetPinMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/reset-pin$/);
      if (resetPinMatch && request.method === "POST") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const targetUserId = decodeURIComponent(resetPinMatch[1]);
        const body = await readJson<{ newPin?: string }>(request);
        const newPin = body?.newPin || "";
        if (!/^\d{6}$/.test(newPin) || WEAK_PINS.has(newPin)) {
          return Response.json({ error: "New temporary PIN must be a strong 6-digit number." }, { status: 400 });
        }

        if (session.role !== "PlatformOwner") {
          const belongs = await env.DB.prepare(
            `SELECT id FROM user_school_memberships
             WHERE user_id = ? AND school_id = ? AND is_active = 1 AND deleted_at IS NULL LIMIT 1`
          )
            .bind(targetUserId, session.active_school_id)
            .first();
          if (!belongs) return Response.json({ error: "User not found in your school." }, { status: 404 });
        }

        const passwordHash = await hashPassword(newPin);
        const ts = nowIso();
        await env.DB.prepare(
          `UPDATE users SET password_hash = ?, must_change_password = 1, updated_at = ?, version = version + 1 WHERE id = ?`
        )
          .bind(passwordHash, ts, targetUserId)
          .run();

        await env.DB.prepare(`UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
          .bind(ts, targetUserId)
          .run();

        await writeAudit(env, {
          schoolId: session.active_school_id,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "USER_PIN_RESET",
          entityType: "user",
          entityId: targetUserId,
          details: `Reset temporary 6-digit PIN for user ${targetUserId}.`,
          request,
        });

        return Response.json({ ok: true });
      }

      const deleteUserMatch = url.pathname.match(/^\/api\/users\/([^/]+)$/);
      if (deleteUserMatch && request.method === "DELETE") {
        const session = await getAuthenticatedSession(request, env);
        if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
        if (!USER_MANAGER_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const targetUserId = decodeURIComponent(deleteUserMatch[1]);
        if (targetUserId === session.user_id) {
          return Response.json({ error: "Use Settings -> Delete Account to remove your own account." }, { status: 400 });
        }

        if (session.role !== "PlatformOwner") {
          const belongs = await env.DB.prepare(
            `SELECT id FROM user_school_memberships
             WHERE user_id = ? AND school_id = ? AND is_active = 1 AND deleted_at IS NULL LIMIT 1`
          )
            .bind(targetUserId, session.active_school_id)
            .first();
          if (!belongs) return Response.json({ error: "User not found in your school." }, { status: 404 });
        }

        const ts = nowIso();
        await env.DB.prepare(
          `UPDATE user_school_memberships SET is_active = 0, deleted_at = ?, updated_at = ? WHERE user_id = ?`
        )
          .bind(ts, ts, targetUserId)
          .run();
        await env.DB.prepare(
          `UPDATE users SET status = 'Disabled', deleted_at = ?, updated_at = ?, version = version + 1 WHERE id = ?`
        )
          .bind(ts, ts, targetUserId)
          .run();
        await env.DB.prepare(`UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`)
          .bind(ts, targetUserId)
          .run();

        await writeAudit(env, {
          schoolId: session.active_school_id,
          actorId: session.user_id,
          actorName: session.full_name,
          action: "USER_DELETED",
          entityType: "user",
          entityId: targetUserId,
          details: `Soft-deleted user account ${targetUserId}.`,
          request,
        });

        return Response.json({ ok: true });
      }

      // -------------------------------------------------------------
      // STUDENTS (Authenticated, tenant-isolated)
      // -------------------------------------------------------------
      if (url.pathname === "/api/students" && request.method === "GET") {
        const session = await getAuthenticatedSession(request, env);
        if (!session || !session.active_school_id) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        if (!STUDENT_LIST_ROLES.has(session.role)) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const { results } = await env.DB.prepare(
          `SELECT id, school_id, class_id, admission_number, full_name, dob, gender,
                  national_id, physical_address, profile_photo_file_id, status,
                  created_at, updated_at, version
           FROM students
           WHERE school_id = ? AND deleted_at IS NULL
           ORDER BY full_name ASC
           LIMIT 100`
        )
          .bind(session.active_school_id)
          .all();

        return Response.json({ students: results });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    } catch {
      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
