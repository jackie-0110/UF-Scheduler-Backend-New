import { Env, json, readJson } from "./http";
import { currentUser, sha256 } from "./auth";

const KINDS = ["bug", "idea", "other"];
const PER_HOUR = 5;

let tableReady = false;
const ensureTable = async (env: Env) => {
  if (tableReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      context TEXT NOT NULL DEFAULT '{}',
      user_id TEXT,
      ip_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`
  ).run();
  tableReady = true;
};

const clip = (v: unknown, n: number) => (typeof v === "string" ? v.trim().slice(0, n) : "");

/** POST /api/feedback {kind, message, email?, context?}: stores a bug report or idea. */
export async function handleFeedback(request: Request, env: Env): Promise<Response> {
  const body = await readJson<{ kind?: unknown; message?: unknown; email?: unknown; context?: unknown }>(request);
  const kind = KINDS.includes(body?.kind as string) ? (body!.kind as string) : "other";
  const message = clip(body?.message, 4000);
  if (message.length < 3) return json({ error: "Write a little more first." }, 400);
  const email = clip(body?.email, 200);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "That email doesn't look right." }, 400);

  // only a few known string fields, so nobody can stuff the table
  const raw = (body?.context && typeof body.context === "object" ? body.context : {}) as Record<string, unknown>;
  const context: Record<string, string> = {};
  for (const key of ["view", "term", "screen", "path"]) {
    const v = clip(raw[key], 100);
    if (v) context[key] = v;
  }
  const ua = clip(request.headers.get("User-Agent"), 300);
  if (ua) context.browser = ua;

  await ensureTable(env);
  const now = Date.now();
  const ipHash = await sha256(request.headers.get("CF-Connecting-IP") || "unknown");
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM feedback WHERE ip_hash = ? AND created_at > ?")
    .bind(ipHash, now - 3_600_000)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= PER_HOUR) return json({ error: "Thanks, that's plenty for now. Try again in an hour." }, 429);

  const user = await currentUser(request, env).catch(() => null);
  await env.DB.prepare(
    "INSERT INTO feedback (kind, message, email, context, user_id, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(kind, message, email || user?.email || "", JSON.stringify(context), user?.id ?? null, ipHash, now)
    .run();
  return json({ ok: true });
}

const isAdmin = (email: string, env: Env) =>
  (env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean).includes(email.toLowerCase());

/** GET /api/feedback: the newest reports, for admins only. */
export async function handleListFeedback(request: Request, env: Env): Promise<Response> {
  const user = await currentUser(request, env);
  if (!user) return json({ error: "sign in first" }, 401);
  if (!isAdmin(user.email, env)) return json({ error: "not allowed" }, 403);
  await ensureTable(env);
  const { results } = await env.DB.prepare(
    "SELECT id, kind, message, email, context, created_at FROM feedback ORDER BY id DESC LIMIT 200"
  ).all<{ id: number; kind: string; message: string; email: string; context: string; created_at: number }>();
  return json({
    feedback: results.map((r) => ({ ...r, context: JSON.parse(r.context || "{}") })),
  });
}

/** DELETE /api/feedback/{id}: clears a report once it's dealt with. */
export async function handleDeleteFeedback(id: number, request: Request, env: Env): Promise<Response> {
  const user = await currentUser(request, env);
  if (!user || !isAdmin(user.email, env)) return json({ error: "not allowed" }, 403);
  await ensureTable(env);
  await env.DB.prepare("DELETE FROM feedback WHERE id = ?").bind(id).run();
  return json({ ok: true });
}
