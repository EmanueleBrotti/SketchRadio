/**
 * Worker Public Entry point:
 *
 *   GET  /api/config   configure client for turnstile
 *   GET  /api/session  check if session is valid
 *   POST /api/session  check if turnstile is valid
 *   GET  /api/ws       WebSocket → sent to durable object
 *   *    /admin/*      moderation endpoint, requires a token
 */

import { getLimits, isDev } from "./config";
import {
  COOKIE_NAME,
  buildSetCookie,
  newSessionId,
  readCookie,
  signSession,
  timingSafeEqual,
  verifySession,
} from "./session";
import type { Env } from "./types";

export { Room } from "./room";

const json = (data: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });

const clientIp = (request: Request) =>
  request.headers.get("CF-Connecting-IP") ?? "local";

const roomStub = (env: Env) => env.ROOM.get(env.ROOM.idFromName("main"));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/config") {
        return json({ turnstileSiteKey: env.TURNSTILE_SITE_KEY || null });
      }
      if (url.pathname === "/api/session")
        return await handleSession(request, env);
      if (url.pathname === "/api/ws")
        return await handleWebSocket(request, env);
      if (url.pathname.startsWith("/admin/"))
        return await handleAdmin(request, env);
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error("Errore non gestito:", err);
      return json({ error: "Errore interno" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;

// ─────────────────────────── Session + Turnstile ───────────────────────────

async function handleSession(request: Request, env: Env): Promise<Response> {
  const current = await verifySession(
    env.SESSION_SECRET,
    readCookie(request, COOKIE_NAME),
  );

  if (request.method === "GET") return json({ ok: current !== null });
  if (request.method !== "POST")
    return json({ error: "Metodo non ammesso" }, { status: 405 });

  // 1) check captcha, bypassed in dev mode
  if (!isDev(env)) {
    if (!env.TURNSTILE_SECRET)
      return json(
        { error: "TURNSTILE_SECRET non configurato" },
        { status: 500 },
      );
    const body = (await request.json().catch(() => ({}))) as { token?: string };
    if (!body.token)
      return json({ error: "Captcha mancante" }, { status: 400 });

    const form = new FormData();
    form.set("secret", env.TURNSTILE_SECRET);
    form.set("response", body.token);
    form.set("remoteip", clientIp(request));
    const check = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      { method: "POST", body: form },
    );
    const result = (await check.json()) as { success?: boolean };
    if (!result.success)
      return json({ error: "Captcha non superato" }, { status: 403 });
  }

  // 2) reuse existing session if valid, otherwise create a new one
  const id = current ?? newSessionId();
  const { SESSION_TTL_SEC } = getLimits(env);
  const value = await signSession(
    env.SESSION_SECRET,
    id,
    Date.now() + SESSION_TTL_SEC * 1000,
  );
  const secure = new URL(request.url).protocol === "https:";
  return json(
    { ok: true },
    {
      headers: { "Set-Cookie": buildSetCookie(value, SESSION_TTL_SEC, secure) },
    },
  );
}

// ─────────────────────────────── WebSocket ───────────────────────────────

async function handleWebSocket(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("Upgrade") !== "websocket")
    return new Response("Requires a WebSocket", { status: 426 });

  const origin = request.headers.get("Origin");
  if (origin) {
    const allowed = String(env.ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const sameOrigin = new URL(origin).host === new URL(request.url).host;
    if (!sameOrigin && !allowed.includes(origin))
      return new Response("Origin not allowed", { status: 403 });
  }

  // Requires a valid session
  const sessionId = await verifySession(
    env.SESSION_SECRET,
    readCookie(request, COOKIE_NAME),
  );
  if (!sessionId)
    return new Response("Session not found or expired", { status: 401 });

  const headers = new Headers(request.headers);
  headers.set("x-session-id", sessionId);
  headers.set("x-client-ip", clientIp(request));
  return roomStub(env).fetch(new Request(request, { headers }));
}

// ───────────────────────────────── Admin ─────────────────────────────────

async function handleAdmin(request: Request, env: Env): Promise<Response> {
  const given = (request.headers.get("Authorization") ?? "").replace(
    /^Bearer\s+/i,
    "",
  );
  const ok =
    !!env.ADMIN_TOKEN && (await timingSafeEqual(given, env.ADMIN_TOKEN));

  const headers = new Headers(request.headers);
  headers.set("x-admin-ok", ok ? "1" : "0");
  headers.set("x-client-ip", clientIp(request));
  return roomStub(env).fetch(new Request(request, { headers }));
}
