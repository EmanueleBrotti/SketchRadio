/**
 * End-to-end test for intermissions. Start the Worker with a 100% increment, so the
 * outcome is deterministic: after every regular track the next boundary MUST be an intermission.
 *
 *   cd worker
 *   npx wrangler dev --var DEV_MODE:true --var SESSION_SECRET:test --var ADMIN_TOKEN:admin \
 *     --var MIN_DURATION_SEC:2 --var DEV_MOCK_DURATION_SEC:3 --var DEV_FALLBACK_DURATION_SEC:30 \
 *     --var ADD_COOLDOWN_FACTOR:1 --var ADD_COOLDOWN_MIN_SEC:0 \
 *     --var INTERMISSION_INCREMENTAL_FACTOR:100
 *   npm run smoke:intermissions        (from another terminal; takes ~25 seconds)
 *
 * Expected timeline once three queued tracks start:
 *   track A · intermission · track B · intermission · track C · fallback
 */
import WebSocket from "ws";

const BASE = process.env.BASE ?? "http://localhost:8787";
const WS_URL = BASE.replace(/^http/, "ws") + "/api/ws";
const ADMIN = process.env.ADMIN_TOKEN ?? "admin";

let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "  ✔" : "  ✘"} ${name}${ok ? "" : " " + extra}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cookieOf = async () =>
  (
    await fetch(`${BASE}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
  ).headers
    .get("set-cookie")
    .split(";")[0];

function connect(cookie) {
  return new Promise((resolve) => {
    const ws = new WebSocket(WS_URL, { headers: { Cookie: cookie } });
    const msgs = [];
    ws.on("message", (raw) => msgs.push(JSON.parse(String(raw))));
    ws.on("open", () =>
      resolve({ ws, msgs, send: (m) => ws.send(JSON.stringify(m)) }),
    );
  });
}

const admin = (path, body) =>
  fetch(`${BASE}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${ADMIN}`,
      "content-type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });

// ───────────────────────────────────────────────────────────────

console.log("Setup");
// Leftovers from a previous run: empty the queue
const leftover = await (await admin("/admin/state")).json();
for (const t of leftover.queue ?? [])
  await admin("/admin/remove", { id: t.id });

const sessions = [await cookieOf(), await cookieOf(), await cookieOf()];
const [A, B, C] = await Promise.all(sessions.map(connect));
for (const [c, id] of [
  [A, "aaaaaaaaaaa"],
  [B, "bbbbbbbbbbb"],
  [C, "ccccccccccc"],
]) {
  c.send({ type: "add", url: `https://youtu.be/${id}` });
}
await sleep(800);
const queued = await (await admin("/admin/state")).json();
check(
  "three tracks are waiting in the queue",
  queued.queueLength === 3,
  JSON.stringify(queued.queueLength),
);

// Watch the radio: every 300 ms ask for the state and record every new item
const seen = [];
const record = (m) => {
  if (m.type !== "state") return;
  const key = `${m.current.track.videoId}@${m.current.startedAt}`;
  if (!seen.some((s) => s.key === key))
    seen.push({ key, ...m.current.track, startedAt: m.current.startedAt });
};
const poll = setInterval(() => A.send({ type: "resync" }), 300);
A.ws.on("message", (raw) => record(JSON.parse(String(raw))));
B.ws.on("message", (raw) => record(JSON.parse(String(raw))));

console.log("Playing the queue (the fallback is skipped by the admin)");
await admin("/admin/skip", {});

// Wait for: A, intermission, B, intermission, C, fallback (max ~40 s)
const kind = (t) =>
  t.id > 0 ? t.title : t.id === -1 ? "intermission" : "fallback";
let votedDuringIntermission = null;
const deadline = Date.now() + 40_000;
while (Date.now() < deadline) {
  await sleep(250);
  const last = seen[seen.length - 1];
  // First intermission: both listeners vote to skip it. It must be ignored.
  if (last?.id === -1 && !votedDuringIntermission) {
    votedDuringIntermission = last.key;
    A.send({ type: "voteSkip" });
    B.send({ type: "voteSkip" });
  }
  if (seen.filter((s) => s.id > 0).length >= 3 && last?.id === 0) break;
}
clearInterval(poll);

// Start from the first regular track (the fallback that played before the skip may or may not have been seen)
const items = seen.slice(seen.findIndex((s) => s.id > 0));
const after = items.map(kind);
console.log("   observed:", after.join(" → "));
check(
  "timeline: track, intermission, track, intermission, track, fallback",
  JSON.stringify(after) ===
    JSON.stringify([
      "Video aaaaaaaaaaa",
      "intermission",
      "Video bbbbbbbbbbb",
      "intermission",
      "Video ccccccccccc",
      "fallback",
    ]),
  JSON.stringify(after),
);
check(
  "the probability persists between boundaries (it was lost on every call before)",
  after.filter((k) => k === "intermission").length === 2,
);
check(
  "never two intermissions in a row, none right before the fallback",
  !after.some(
    (k, i) =>
      k === "intermission" &&
      (after[i + 1] === "intermission" || after[i + 1] === "fallback"),
  ),
);

// Every item starts exactly when the previous one ended (no gaps, no overlaps)
const continuous = items.every(
  (it, i) =>
    i === 0 ||
    it.startedAt === items[i - 1].startedAt + items[i - 1].durationSec * 1000,
);
check("each item starts exactly when the previous one ended", continuous);

const inter = items.find((i) => i.id === -1);
check(
  "the intermission has its own id (-1), not the fallback one",
  !!inter && inter.id === -1 && !!inter.videoId,
);
check(
  "voting to skip an intermission is ignored",
  votedDuringIntermission !== null &&
    items.filter((i) => i.id === -1).length === 2 &&
    items[1].id === -1 &&
    items[2].id > 0 &&
    items[2].startedAt === items[1].startedAt + items[1].durationSec * 1000,
);

A.ws.close();
B.ws.close();
C.ws.close();
console.log(failures === 0 ? "\nAll good ✔" : `\n${failures} checks failed ✘`);
process.exit(failures === 0 ? 0 : 1);
