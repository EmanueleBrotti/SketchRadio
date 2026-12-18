/**
 * Room: Durable Object / Radio
 */

import { DurableObject } from "cloudflare:workers";
import type {
  ClientMessage,
  ErrorCode,
  NowPlaying,
  PublicTrack,
  ServerMessage,
  SkipInfo,
} from "../../shared/protocol";
import {
  FALLBACK_TRACK_ID,
  INTERMISSION_TRACK_ID,
} from "../../shared/protocol";
import { parseVideoId } from "../../shared/youtube";
import {
  getFallback,
  getIntermissions,
  getLimits,
  type Limits,
} from "./config";
import { sha256Hex } from "./session";
import type { Env, Track } from "./types";
import { fetchVideo, type VideoInfo } from "./youtube";

interface Attachment {
  sessionId: string; // empty for devices
  ip: string;
  // "device" = device with a token (e.g. Raspberry Pi). Missing on old sockets = listener.
  role?: "listener" | "device";
  deviceId?: string;
}

const MESSAGES: Record<ErrorCode, string> = {
  INVALID_LINK:
    "Invalid url. Only links from Youtube or Youtube Music are accepted.",
  NOT_MUSIC: "Invalid Link. This video is not in the music category.",
  UNAVAILABLE: "Song is unavailable.",
  AGE_RESTRICTED: "Age restricted videos are not supported.",
  TOO_SHORT: "Song is too short.",
  TOO_LONG: "Song is too long. Max. 10 minutes.",
  BLOCKED: "Song is not allowed by the administrator.",
  COOLDOWN: "Chill, you already added a track recently.",
  RATE_LIMITED: "Too many attempts, try again later.",
  BANNED: "You cannot add songs.",
  QUEUE_FULL: "Queue is full, try again later.",
  ALREADY_VOTED: "Chill, you already voted to skip this track.",
  API_ERROR: "YouTube is not responding at the moment. Please try again later.",
  FORBIDDEN: "This device cannot perform this action.",
  BAD_REQUEST: "Invalid request.",
};

const HOUR_MS = 3600_000;

export class Room extends DurableObject<Env> {
  private readonly limits: Limits;
  private readonly sql: SqlStorage;

  private lock: Promise<unknown> = Promise.resolve();

  private queueLength = 0;

  private ipHits = new Map<string, { windowStart: number; count: number }>();
  private adminFails = new Map<
    string,
    { windowStart: number; count: number }
  >();
  private deviceFails = new Map<
    string,
    { windowStart: number; count: number }
  >();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.limits = getLimits(env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        video_id TEXT NOT NULL, title TEXT NOT NULL, channel_id TEXT NOT NULL,
        duration_sec INTEGER NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS cooldowns (
        session_id TEXT PRIMARY KEY, until INTEGER NOT NULL, fail_streak INTEGER NOT NULL DEFAULT 0)`);
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS skip_votes (session_id TEXT PRIMARY KEY)`,
      );
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS bans (kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (kind, value))`,
      );
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
      );
      // Devices with their own token. Only the SHA-256 hash of the token is stored
      this.sql.exec(`CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        scope TEXT NOT NULL DEFAULT 'listen', -- only "listen" for now: receive the state
        created_at INTEGER NOT NULL, last_seen INTEGER, expires_at INTEGER, revoked_at INTEGER)`);
      this.queueLength = Number(
        this.sql.exec("SELECT COUNT(*) AS n FROM queue").one().n,
      );
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/ws") return this.acceptSocket(request);
    if (url.pathname.startsWith("/admin/"))
      return this.handleAdmin(request, url);
    return new Response("Not found", { status: 404 });
  }

  private async acceptSocket(request: Request): Promise<Response> {
    const ip = request.headers.get("x-client-ip") ?? "local";

    let deviceId: string | null = null;
    const deviceHash = request.headers.get("x-device-hash");
    if (deviceHash) {
      const t = Date.now();
      // Too many wrong tokens from this IP: 429 without even looking at the table
      const w = this.deviceFails.get(ip);
      if (
        w &&
        t - w.windowStart <= HOUR_MS &&
        w.count >= this.limits.DEVICE_FAILS_PER_HOUR
      ) {
        return new Response("Too many attempts", { status: 429 });
      }
      deviceId = this.findActiveDevice(deviceHash, t);
      if (!deviceId) {
        this.hitWindow(this.deviceFails, ip, t, Infinity); // count the failure
        return new Response("Device not authorized", { status: 401 });
      }
      // One token = one connection: if there is one already, the old one is closed
      this.closeDeviceSockets(deviceId, 4001, "Replaced by a new connection");
      this.sql.exec(
        "UPDATE devices SET last_seen = ? WHERE id = ?",
        t,
        deviceId,
      );
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    const attachment: Attachment = deviceId
      ? { sessionId: "", ip, role: "device", deviceId }
      : {
          sessionId: request.headers.get("x-session-id") ?? "",
          ip,
          role: "listener",
        };
    server.serializeAttachment(attachment);

    await this.serial(async () => {
      const now = Date.now();
      if (await this.advance(now)) this.broadcast(this.buildState(now));
      this.send(server, this.buildState(now));
      if (!deviceId) {
        // Devices are not listeners: no personal cooldown, listener count unchanged
        this.sendCooldown(server, attachment.sessionId, now);
        this.broadcastMeta(); // update number of listeners
      }
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(
    ws: WebSocket,
    raw: string | ArrayBuffer,
  ): Promise<void> {
    if (typeof raw !== "string" || raw.length > 2000) return;
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att) return;

    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      return this.sendError(ws, "BAD_REQUEST");
    }

    await this.serial(async () => {
      try {
        // Devices receive the state and can ask for a resync, nothing else
        if (att.role === "device" && msg.type !== "resync")
          return this.sendError(ws, "FORBIDDEN");
        switch (msg.type) {
          case "add":
            return await this.handleAdd(ws, att, msg.url);
          case "voteSkip":
            return await this.handleVoteSkip(ws, att);
          case "resync": {
            const now = Date.now();
            if (await this.advance(now)) this.broadcast(this.buildState(now));
            else this.send(ws, this.buildState(now));
            return;
          }
          default:
            return this.sendError(ws, "BAD_REQUEST");
        }
      } catch (err) {
        console.error("Handler error:", err);
        this.sendError(ws, "BAD_REQUEST");
      }
    });
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.touchDevice(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "chiuso");
    } catch {}
    await this.onListenerLeft(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.touchDevice(ws);
    await this.onListenerLeft(ws);
  }

  // when a listener leaves, check if new vote threshord is enough to skip the song
  private onListenerLeft(ws: WebSocket): Promise<void> {
    return this.serial(async () => {
      const now = Date.now();
      if (await this.skipIfThresholdReached(now, ws))
        this.broadcast(this.buildState(now, ws));
      else this.broadcastMeta(ws);
    });
  }

  // ───────────────────────────── Adding a track ─────────────────────────────

  private async handleAdd(
    ws: WebSocket,
    att: Attachment,
    url: string,
  ): Promise<void> {
    const now = Date.now();
    const { sessionId, ip } = att;

    if (this.isBanned("session", sessionId))
      return this.sendError(ws, "BANNED");

    // IP rate limit
    const ipRetry = this.hitWindow(
      this.ipHits,
      ip,
      now,
      this.limits.IP_ATTEMPTS_PER_HOUR,
    );
    if (ipRetry > 0) return this.sendError(ws, "RATE_LIMITED", ipRetry);

    // Session cooldown
    const row = this.getCooldown(sessionId);
    if (row && row.until > now)
      return this.sendError(ws, "COOLDOWN", row.until - now);

    // wrong url
    if (typeof url !== "string")
      return this.fail(ws, sessionId, "INVALID_LINK", now);
    const videoId = parseVideoId(url);
    if (!videoId) return this.fail(ws, sessionId, "INVALID_LINK", now);

    // api error
    let info: VideoInfo | null;
    try {
      info = await fetchVideo(this.env, videoId);
    } catch (err) {
      console.error("Errore YouTube:", err);
      return this.sendError(ws, "API_ERROR");
    }

    // full queue
    if (this.queueLength >= this.limits.QUEUE_SAFETY_CAP)
      return this.sendError(ws, "QUEUE_FULL");

    // valid track
    const problem = this.checkVideo(info);
    if (problem || !info)
      return this.fail(ws, sessionId, problem ?? "UNAVAILABLE", now);

    // add track
    this.sql.exec(
      "INSERT INTO queue (video_id, title, channel_id, duration_sec, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?)",
      info.videoId,
      info.title,
      info.channelId,
      info.durationSec,
      sessionId,
      now,
    );
    this.queueLength++;

    // add cooldown (a fraction of the track, with a minimum: see LIMITS), reset failed cooldowns, confirm track
    const cooldownMs = Math.max(
      info.durationSec * this.limits.ADD_COOLDOWN_FACTOR * 1000,
      this.limits.ADD_COOLDOWN_MIN_SEC * 1000,
    );
    this.setCooldown(sessionId, now + cooldownMs, 0);
    this.pruneCooldowns(now);
    this.sendToSession(sessionId, {
      type: "cooldown",
      remainingMs: cooldownMs,
    });
    this.send(ws, { type: "added", title: info.title });

    await this.advance(now);
    this.broadcast(this.buildState(now));
  }

  // track rules, sends error messages if not valid
  private checkVideo(info: VideoInfo | null): ErrorCode | null {
    if (!info) return "UNAVAILABLE";
    if (
      info.live ||
      !info.embeddable ||
      (info.privacyStatus !== "public" && info.privacyStatus !== "unlisted")
    )
      return "UNAVAILABLE";
    if (info.ageRestricted) return "AGE_RESTRICTED";
    //if (info.categoryId !== "10") return "NOT_MUSIC"; // 10 = Music
    if (info.durationSec < this.limits.MIN_DURATION_SEC) return "TOO_SHORT";
    if (info.durationSec > this.limits.MAX_DURATION_SEC) return "TOO_LONG";
    if (
      this.isBanned("video", info.videoId) ||
      this.isBanned("channel", info.channelId)
    )
      return "BLOCKED";
    return null;
  }

  /**
   * Failed attempt, each future failed attempt increases the cooldown (max: 5 minutes)
   */
  private fail(
    ws: WebSocket,
    sessionId: string,
    code: ErrorCode,
    now: number,
  ): void {
    const row = this.getCooldown(sessionId);
    const streak = row?.fail_streak ?? 0;
    const penaltyMs =
      Math.min(
        this.limits.FAIL_COOLDOWN_MAX_SEC,
        this.limits.FAIL_COOLDOWN_BASE_SEC * 2 ** streak,
      ) * 1000;
    const until = Math.max(row?.until ?? 0, now + penaltyMs);
    this.setCooldown(sessionId, until, streak + 1);
    this.sendError(ws, code, undefined, until - now);
    this.sendToSession(sessionId, {
      type: "cooldown",
      remainingMs: until - now,
    });
  }

  // ───────────────────────────── Skipping tracks ─────────────────────────────

  // Nothing to skip when the fallback plays with an empty queue, or during an
  // intermission, otherwise spamming votes would restart the track for everybody.
  private isUnskippable(): boolean {
    const id = this.getCurrent()?.track.id;
    return (
      id === INTERMISSION_TRACK_ID ||
      (id === FALLBACK_TRACK_ID && this.queueLength === 0)
    );
  }

  /**
   * Song is skipped if the current threshold is reached, called on vote and when a listener leaves
   */
  private async skipIfThresholdReached(
    now: number,
    excluding?: WebSocket,
  ): Promise<boolean> {
    if (this.isUnskippable()) return false;

    const { votes, needed } = this.skipInfo(excluding);
    if (votes === 0 || votes < needed) return false;
    this.skipCurrent(now);
    await this.advance(now);
    return true;
  }

  private async handleVoteSkip(ws: WebSocket, att: Attachment): Promise<void> {
    if (this.isBanned("session", att.sessionId)) return;
    const now = Date.now();
    await this.advance(now);

    if (this.isUnskippable()) return;

    // 1 vote per session and track
    const already =
      this.sql
        .exec("SELECT 1 FROM skip_votes WHERE session_id = ?", att.sessionId)
        .toArray().length > 0;
    if (already) return this.sendError(ws, "ALREADY_VOTED");
    this.sql.exec(
      "INSERT INTO skip_votes (session_id) VALUES (?)",
      att.sessionId,
    );

    if (await this.skipIfThresholdReached(now))
      this.broadcast(this.buildState(now));
    else this.broadcastMeta();
  }

  private skipInfo(excluding?: WebSocket): SkipInfo {
    const { SKIP_PERCENT, SKIP_MIN_VOTES, SKIP_MAX_VOTES } = this.limits;

    const listenerCount = this.listenerCount(excluding);
    const needed = Math.min(
      SKIP_MAX_VOTES,
      Math.max(SKIP_MIN_VOTES, Math.ceil(SKIP_PERCENT * listenerCount)),
      listenerCount, //if there are not enough listeners to meet the min vote quota
    );

    const votes = Number(
      this.sql.exec("SELECT COUNT(*) AS n FROM skip_votes").one().n,
    );
    return { votes, needed };
  }

  // ───────────────────── next track ─────────────────────

  private async advance(now: number): Promise<boolean> {
    let cur = this.getCurrent();
    let changed = false;

    if (!cur) {
      cur = await this.startNext(now, now, null);
      changed = true;
    }

    while (now >= cur.startedAt + cur.track.durationSec * 1000) {
      cur = await this.startNext(
        cur.startedAt + cur.track.durationSec * 1000,
        now,
        cur,
      );
      changed = true;
    }

    if (changed) {
      this.setCurrent(cur);
      this.sql.exec("DELETE FROM skip_votes"); // new song -> reset votes
    }
    return changed;
  }

  /**
   * Picks what starts at time `t` (the instant the previous item ended). `prev` is
   * that previous item, or null on the very first start.
   */
  private async startNext(
    t: number,
    now: number,
    prev: NowPlaying | null,
  ): Promise<NowPlaying> {
    // Intermission: rolled between two regular tracks
    if (prev && prev.track.id > 0 && this.queueLength > 0) {
      if (Math.random() * 100 < this.getIntermissionChance()) {
        this.setIntermissionChance(this.limits.INTERMISSION_STARTING_FACTOR); //reset probability
        const list = getIntermissions(this.env);
        const pick = list[Math.floor(Math.random() * list.length)];

        return {
          track: {
            id: INTERMISSION_TRACK_ID,
            videoId: pick.videoId,
            title: pick.title,
            durationSec: pick.durationSec,
          },
          startedAt: t,
        };
      }
    }

    for (;;) {
      const next = this.popQueue();

      if (!next) {
        // empty queue
        const fb = getFallback(this.env);
        const loops = Math.floor(
          Math.max(0, now - t) / (fb.durationSec * 1000),
        );
        return {
          track: {
            id: FALLBACK_TRACK_ID,
            videoId: fb.videoId,
            title: fb.title,
            durationSec: fb.durationSec,
          },
          startedAt: t + loops * fb.durationSec * 1000,
        };
      }

      const end = t + next.durationSec * 1000;
      if (end <= now) {
        t = end;
        continue;
      }
      if (await this.stillPlayable(next)) {
        // a regular track starts: the intermission chance goes up
        this.setIntermissionChance(
          this.getIntermissionChance() +
            this.limits.INTERMISSION_INCREMENTAL_FACTOR,
        );
        return { track: this.toPublic(next), startedAt: t };
      }
    }
  }

  private async stillPlayable(track: Track): Promise<boolean> {
    if (
      this.isBanned("video", track.videoId) ||
      this.isBanned("channel", track.channelId) ||
      this.isBanned("session", track.addedBy)
    )
      return false;
    try {
      const info = await fetchVideo(this.env, track.videoId);
      return (
        !!info &&
        info.embeddable &&
        !info.live &&
        !info.ageRestricted &&
        (info.privacyStatus === "public" || info.privacyStatus === "unlisted")
      );
    } catch {
      return true;
    }
  }

  private skipCurrent(now: number): void {
    const cur = this.getCurrent();
    if (!cur) return;
    this.setCurrent({
      track: cur.track,
      startedAt: now - cur.track.durationSec * 1000,
    });
  }

  // ───────────────────────────── storage access ─────────────────────────────

  private getCurrent(): NowPlaying | null {
    const row = this.sql
      .exec("SELECT value FROM kv WHERE key = 'current'")
      .toArray()[0];
    return row ? (JSON.parse(String(row.value)) as NowPlaying) : null;
  }

  // Intermission chance (in %). It lives in storage, to survive between calls
  private getIntermissionChance(): number {
    const row = this.sql
      .exec("SELECT value FROM kv WHERE key = 'intermission_chance'")
      .toArray()[0];
    return row ? Number(row.value) : this.limits.INTERMISSION_STARTING_FACTOR;
  }

  private setIntermissionChance(percent: number): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO kv (key, value) VALUES ('intermission_chance', ?)",
      String(Math.min(100, Math.max(0, percent))),
    );
  }

  private setCurrent(cur: NowPlaying): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO kv (key, value) VALUES ('current', ?)",
      JSON.stringify(cur),
    );
  }

  private popQueue(): Track | null {
    const row = this.sql
      .exec("SELECT * FROM queue ORDER BY id LIMIT 1")
      .toArray()[0];
    if (!row) return null;
    this.sql.exec("DELETE FROM queue WHERE id = ?", row.id);
    this.queueLength--;
    return this.rowToTrack(row);
  }

  private rowToTrack(r: Record<string, SqlStorageValue>): Track {
    return {
      id: Number(r.id),
      videoId: String(r.video_id),
      title: String(r.title),
      channelId: String(r.channel_id),
      durationSec: Number(r.duration_sec),
      addedBy: String(r.added_by),
      addedAt: Number(r.added_at),
    };
  }

  private toPublic(t: Track): PublicTrack {
    return {
      id: t.id,
      videoId: t.videoId,
      title: t.title,
      durationSec: t.durationSec,
    };
  }

  private getCooldown(
    sessionId: string,
  ): { until: number; fail_streak: number } | null {
    const r = this.sql
      .exec(
        "SELECT until, fail_streak FROM cooldowns WHERE session_id = ?",
        sessionId,
      )
      .toArray()[0];
    return r
      ? { until: Number(r.until), fail_streak: Number(r.fail_streak) }
      : null;
  }

  private setCooldown(sessionId: string, until: number, streak: number): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO cooldowns (session_id, until, fail_streak) VALUES (?, ?, ?)",
      sessionId,
      until,
      streak,
    );
  }

  // delete cooldowns after 1 hour
  private pruneCooldowns(now: number): void {
    this.sql.exec("DELETE FROM cooldowns WHERE until < ?", now - HOUR_MS);
  }

  private isBanned(
    kind: "session" | "video" | "channel",
    value: string,
  ): boolean {
    return (
      this.sql
        .exec("SELECT 1 FROM bans WHERE kind = ? AND value = ?", kind, value)
        .toArray().length > 0
    );
  }

  private hitWindow(
    map: Map<string, { windowStart: number; count: number }>,
    key: string,
    now: number,
    max: number,
  ): number {
    if (map.size > 10_000)
      for (const [k, v] of map)
        if (now - v.windowStart > HOUR_MS) map.delete(k);
    let w = map.get(key);
    if (!w || now - w.windowStart > HOUR_MS)
      map.set(key, (w = { windowStart: now, count: 0 }));
    w.count++;
    return w.count > max ? w.windowStart + HOUR_MS - now : 0;
  }

  // ───────────────────────────── sending messages ─────────────────────────────

  private buildState(now: number, excluding?: WebSocket): ServerMessage {
    const rows = this.sql
      .exec(
        "SELECT id, video_id, title, duration_sec FROM queue ORDER BY id LIMIT ?",
        this.limits.QUEUE_PUBLIC_SIZE,
      )
      .toArray();
    return {
      type: "state",
      current: this.getCurrent()!,
      serverNow: now,
      queue: rows.map((r) => ({
        id: Number(r.id),
        videoId: String(r.video_id),
        title: String(r.title),
        durationSec: Number(r.duration_sec),
      })),
      queueLength: this.queueLength,
      listeners: this.listenerCount(excluding),
      skip: this.skipInfo(excluding),
    };
  }

  // Listeners = open sockets of people. Devices do NOT count (nor in the skip threshold).
  private listenerCount(excluding?: WebSocket): number {
    return this.ctx
      .getWebSockets()
      .filter(
        (s) =>
          s !== excluding &&
          s.readyState === WebSocket.OPEN &&
          (s.deserializeAttachment() as Attachment | null)?.role !== "device",
      ).length;
  }

  // ───────────────────────────── Devices ─────────────────────────────

  // Id of the device with this token hash, if not revoked or expired
  private findActiveDevice(tokenHash: string, now: number): string | null {
    const row = this.sql
      .exec(
        "SELECT id FROM devices WHERE token_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
        tokenHash,
        now,
      )
      .toArray()[0];
    return row ? String(row.id) : null;
  }

  // Closes every socket of a device. Codes 4000-4999 are free for applications.
  private closeDeviceSockets(
    deviceId: string,
    code: number,
    reason: string,
  ): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (
        (ws.deserializeAttachment() as Attachment | null)?.deviceId === deviceId
      ) {
        try {
          ws.close(code, reason);
        } catch {}
      }
    }
  }

  // Updates "last seen" when a device disconnects
  private touchDevice(ws: WebSocket): void {
    const id = (ws.deserializeAttachment() as Attachment | null)?.deviceId;
    if (id)
      this.sql.exec(
        "UPDATE devices SET last_seen = ? WHERE id = ?",
        Date.now(),
        id,
      );
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {}
  }

  private broadcast(msg: ServerMessage): void {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {}
    }
  }

  private broadcastMeta(excluding?: WebSocket): void {
    this.broadcast({
      type: "meta",
      listeners: this.listenerCount(excluding),
      skip: this.skipInfo(excluding),
    });
  }

  private sendError(
    ws: WebSocket,
    code: ErrorCode,
    retryAfterMs?: number,
    cooldownMs?: number,
  ): void {
    this.send(ws, {
      type: "error",
      code,
      message: MESSAGES[code],
      retryAfterMs: retryAfterMs ?? cooldownMs,
    });
  }

  private sendToSession(sessionId: string, msg: ServerMessage): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (
        (ws.deserializeAttachment() as Attachment | null)?.sessionId ===
        sessionId
      )
        this.send(ws, msg);
    }
  }

  private sendCooldown(ws: WebSocket, sessionId: string, now: number): void {
    const row = this.getCooldown(sessionId);
    if (row && row.until > now)
      this.send(ws, { type: "cooldown", remainingMs: row.until - now });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lock.then(fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  // ───────────────────────────────  (admin) ───────────────────────────────

  /**
   * Endpoint: GET /admin/state · POST /admin/skip · /admin/remove · /admin/ban · /admin/unban
   * Devices: POST /admin/devices (create) · GET /admin/devices · POST /admin/devices/revoke
   */
  private async handleAdmin(request: Request, url: URL): Promise<Response> {
    const now = Date.now();
    const ip = request.headers.get("x-client-ip") ?? "local";
    const ok = request.headers.get("x-admin-ok") === "1";

    const w = this.adminFails.get(ip);
    if (
      w &&
      now - w.windowStart <= HOUR_MS &&
      w.count >= this.limits.ADMIN_FAILS_PER_HOUR
    ) {
      return Response.json({ error: "Too many attempts" }, { status: 429 });
    }
    if (!ok) {
      this.hitWindow(this.adminFails, ip, now, Infinity);
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    return this.serial(async () => {
      const body =
        request.method === "POST"
          ? ((await request.json().catch(() => ({}))) as Record<string, any>)
          : {};
      switch (`${request.method} ${url.pathname}`) {
        case "GET /admin/state": {
          const queue = this.sql
            .exec("SELECT * FROM queue ORDER BY id LIMIT 200")
            .toArray()
            .map((r) => this.rowToTrack(r));
          const bans = this.sql.exec("SELECT kind, value FROM bans").toArray();
          return Response.json({
            current: this.getCurrent(),
            queueLength: this.queueLength,
            queue,
            bans,
            listeners: this.listenerCount(),
          });
        }
        case "POST /admin/skip": {
          this.skipCurrent(now);
          await this.advance(now);
          this.broadcast(this.buildState(now));
          return Response.json({ ok: true });
        }
        case "POST /admin/remove": {
          this.sql.exec("DELETE FROM queue WHERE id = ?", Number(body.id));
          this.queueLength = Number(
            this.sql.exec("SELECT COUNT(*) AS n FROM queue").one().n,
          );
          this.broadcast(this.buildState(now));
          return Response.json({ ok: true });
        }
        case "POST /admin/ban":
        case "POST /admin/unban": {
          const kind = body.kind as string;
          const value = String(body.value ?? "");
          if (!["session", "video", "channel"].includes(kind) || !value)
            return Response.json(
              { error: "kind/value non validi" },
              { status: 400 },
            );
          if (url.pathname.endsWith("/unban")) {
            this.sql.exec(
              "DELETE FROM bans WHERE kind = ? AND value = ?",
              kind,
              value,
            );
          } else {
            this.sql.exec(
              "INSERT OR IGNORE INTO bans (kind, value) VALUES (?, ?)",
              kind,
              value,
            );
            const column = {
              session: "added_by",
              video: "video_id",
              channel: "channel_id",
            }[kind as "session" | "video" | "channel"];
            this.sql.exec(`DELETE FROM queue WHERE ${column} = ?`, value);
            this.queueLength = Number(
              this.sql.exec("SELECT COUNT(*) AS n FROM queue").one().n,
            );
            this.broadcast(this.buildState(now));
          }
          return Response.json({ ok: true });
        }
        // ── Devices: POST creates (the token is shown ONCE), GET lists, POST revokes ──
        case "POST /admin/devices": {
          const name = String(body.name ?? "")
            .trim()
            .slice(0, 60);
          if (!name)
            return Response.json(
              { error: "name is required" },
              { status: 400 },
            );
          const days = Number(body.expiresInDays); // optional: expiry in days
          const id = crypto.randomUUID().slice(0, 8);
          // 256 random bits. The "srd_" prefix makes it recognizable (and secret scanners notice it).
          const token =
            "srd_" +
            [...crypto.getRandomValues(new Uint8Array(32))]
              .map((b) => b.toString(16).padStart(2, "0"))
              .join("");
          this.sql.exec(
            "INSERT INTO devices (id, name, token_hash, scope, created_at, expires_at) VALUES (?, ?, ?, 'listen', ?, ?)",
            id,
            name,
            await sha256Hex(token),
            now,
            days > 0 ? now + days * 86_400_000 : null,
          );
          return Response.json(
            {
              id,
              name,
              token,
              note: "The token will not be shown again. Save it somewhere safe.",
            },
            { status: 201 },
          );
        }
        case "GET /admin/devices": {
          const connected = new Set(
            this.ctx
              .getWebSockets()
              .map(
                (ws) =>
                  (ws.deserializeAttachment() as Attachment | null)?.deviceId,
              ),
          );
          const devices = this.sql
            .exec(
              "SELECT id, name, scope, created_at, last_seen, expires_at, revoked_at FROM devices ORDER BY created_at",
            )
            .toArray()
            .map((d) => ({ ...d, connected: connected.has(String(d.id)) }));
          return Response.json({ devices });
        }
        case "POST /admin/devices/revoke": {
          const id = String(body.id ?? "");
          const result = this.sql.exec(
            "UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
            now,
            id,
          );
          result.toArray();
          if (result.rowsWritten === 0)
            return Response.json(
              { error: "Device not found or already revoked" },
              { status: 404 },
            );
          this.closeDeviceSockets(id, 4003, "Token revoked"); // out immediately
          return Response.json({ ok: true });
        }
        default:
          return Response.json({ error: "Unknown Endpoint" }, { status: 404 });
      }
    });
  }
}
