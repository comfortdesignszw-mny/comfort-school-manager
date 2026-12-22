interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
}

interface SessionRow {
  user_id: string;
  active_school_id: string | null;
  expires_at: string;
  revoked_at: string | null;
  role: string;
}

const STUDENT_LIST_ROLES = new Set([
  "TenantAdmin",
  "HeadTeacher",
  "Teacher",
  "Bursar",
  "Admissions",
]);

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

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function getAuthenticatedSession(
  request: Request,
  env: Env
): Promise<SessionRow | null> {
  const token = extractToken(request);
  if (!token) return null;

  const tokenHash = await sha256Hex(token);
  const session = await env.DB.prepare(
    `SELECT s.user_id, s.active_school_id, s.expires_at, s.revoked_at, m.role
     FROM user_sessions s
     INNER JOIN user_school_memberships m
       ON m.user_id = s.user_id
      AND m.school_id = s.active_school_id
      AND m.is_active = 1
      AND m.deleted_at IS NULL
     WHERE s.token_hash = ?
       AND s.revoked_at IS NULL
       AND s.active_school_id IS NOT NULL
     LIMIT 1`
  )
    .bind(tokenHash)
    .first<SessionRow>();

  if (!session) return null;
  if (Date.parse(session.expires_at) <= Date.now()) return null;

  return session;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    try {
      if (url.pathname === "/api/health" && request.method === "GET") {
        const row = await env.DB.prepare("SELECT 1 AS ok").first();
        return Response.json({ status: "ok", db: row });
      }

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
      return Response.json(
        { error: "Internal server error" },
        { status: 500 }
      );
    }
  },
} satisfies ExportedHandler<Env>;
