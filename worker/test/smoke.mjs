/**
 * Smoke test end-to-end with the real worker (the one started with `wrangler dev`).
 *
 * Start the backend with "fast" values (a few seconds, and the add-cooldown equal
 * to the whole track so it expires quickly):
 *
 *   cd worker
 *   npx wrangler dev --var DEV_MODE:true --var SESSION_SECRET:test --var ADMIN_TOKEN:admin \
 *     --var MIN_DURATION_SEC:2 --var DEV_MOCK_DURATION_SEC:3 --var DEV_FALLBACK_DURATION_SEC:30 \
 *     --var ADD_COOLDOWN_FACTOR:1 --var ADD_COOLDOWN_MIN_SEC:0 \
 *     --var INTERMISSION_INCREMENTAL_FACTOR:0
 *
 * then, from another terminal:  npm run smoke
 *
 * Run it directly against the Worker (port 8787): Vite only proxies /api, not /admin.
 * The test deliberately ends by locking the admin IP (rate limit check): restart
 * `wrangler dev` before running it again.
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

async function newSession() {
  const res = await fetch(`${BASE}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}

function connect(cookie, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, {
      headers: { Cookie: cookie, ...headers },
    });
    const msgs = [];
    const waiters = [];
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      msgs.push(m);
      waiters.slice().forEach((w) => w(m));
    });
    const client = {
      ws,
      msgs,
      clear: () => (msgs.length = 0),
      send: (m) => ws.send(JSON.stringify(m)),

      waitFor(pred, ms = 4000) {
        const found = msgs.find(pred);
        if (found) return Promise.resolve(found);
        return new Promise((res) => {
          const t = setTimeout(() => res(null), ms);
          const w = (m) => {
            if (pred(m)) {
              clearTimeout(t);
              waiters.splice(waiters.indexOf(w), 1);
              res(m);
            }
          };
          waiters.push(w);
        });
      },
    };
    ws.on("open", () => resolve(client));
    ws.on("unexpected-response", (_req, res) =>
      reject(Object.assign(new Error("refused"), { status: res.statusCode })),
    );
    ws.on("error", () => {});
  });
}

const admin = (path, init = {}, token = ADMIN) =>
  fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
  });

const post = (path, body = {}) =>
  admin(path, { method: "POST", body: JSON.stringify(body) }).catch(() => {});
await post("/admin/unban", { kind: "video", value: "ccccccccccc" });
const leftover = await admin("/admin/state")
  .then((r) => r.json())
  .catch(() => ({ queue: [] }));
for (const t of leftover.queue ?? []) await post("/admin/remove", { id: t.id });
await post("/admin/skip");

console.log("configuring session");
const cfg = await (await fetch(`${BASE}/api/config`)).json();
check("GET /api/config responds", "turnstileSiteKey" in cfg);
const cookieA = await newSession();
const cookieB = await newSession();
check(
  "POST /api/session releases a cookie",
  cookieA.startsWith("sr_session=") && cookieA !== cookieB,
);

console.log("Accessing WebSocket");
check(
  "without cookie: 401",
  (await connect("").catch((e) => e)).status === 401,
);
check(
  "invalid cookie: 401",
  (await connect("sr_session=abc.123.zzz").catch((e) => e)).status === 401,
);
check(
  "foreign origin: 403",
  (await connect(cookieA, { Origin: "https://evil.example" }).catch((e) => e))
    .status === 403,
);

console.log("Initial state");
const A = await connect(cookieA);
const first = await A.waitFor((m) => m.type === "state");
check("state is available", !!first);
check(
  "empty queue, play fallback (id 0)",
  first?.current.track.id === 0 && first.queueLength === 0,
);
const B = await connect(cookieB);
await B.waitFor((m) => m.type === "state");
const meta = await A.waitFor((m) => m.type === "meta" && m.listeners === 2);
check("the listener counter rises to 2", !!meta);
check(
  "skip threshold = min 2 (30% of 2 = 1 → minimum 2)",
  meta?.skip.needed === 2,
);

console.log("adding songs, limits");
B.clear();
B.send({
  type: "add",
  url: "https://music.youtube.com/watch?v=aaaaaaaaaaa&list=xyz",
});
check(
  "B adds a YouTube Music link",
  !!(await B.waitFor((m) => m.type === "added")),
);
const st = await B.waitFor((m) => m.type === "state" && m.queueLength === 1);
check(
  "the track is added to the queue, with title fetched from the server",
  st?.queue[0]?.title === "Video aaaaaaaaaaa",
);
check(
  "B receives its cooldown",
  !!(await B.waitFor((m) => m.type === "cooldown")),
);

B.clear();
B.send({ type: "add", url: "https://youtu.be/bbbbbbbbbbb" });
check(
  "B retries: COOLDOWN",
  (await B.waitFor((m) => m.type === "error"))?.code === "COOLDOWN",
);

A.clear();
A.send({ type: "add", url: "https://example.com/non-youtube" });
check(
  "A sends an invalid link: INVALID_LINK",
  (await A.waitFor((m) => m.type === "error"))?.code === "INVALID_LINK",
);
A.clear();
A.send({ type: "add", url: "https://youtu.be/ddddddddddd" });
const e2 = await A.waitFor((m) => m.type === "error");
check(
  "even after a failure, the cooldown is triggered",
  e2?.code === "COOLDOWN" && e2.retryAfterMs > 0,
);

console.log("Voto per saltare");
A.clear();
A.send({ type: "voteSkip" });
const m1 = await A.waitFor((m) => m.type === "meta" && m.skip.votes === 1);
check("1/2", !!m1);
A.clear();
A.send({ type: "voteSkip" });
check(
  "tries to vote again",
  (await A.waitFor((m) => m.type === "error"))?.code === "ALREADY_VOTED",
);
A.clear();
B.send({ type: "voteSkip" });
const skipped = await A.waitFor(
  (m) => m.type === "state" && m.current.track.videoId === "aaaaaaaaaaa",
);
check("track in queue", !!skipped && skipped.queueLength === 0);
check("votes reset to zero", skipped?.skip.votes === 0);

await sleep(3600);
A.clear();
A.send({ type: "resync" });
const after = await A.waitFor((m) => m.type === "state");
check("fallback track", after?.current.track.id === 0);

console.log("Cooldown expired + moderation");
await sleep(500);
B.clear();
B.send({ type: "add", url: "https://youtu.be/ccccccccccc" });
const addC = await B.waitFor((m) => m.type === "added" || m.type === "error");
check("B can add again", addC?.type === "added", JSON.stringify(addC));

check("no token, 401", (await fetch(`${BASE}/admin/state`)).status === 401);
check(
  "wrong token, 401",
  (await admin("/admin/state", {}, "sbagliato")).status === 401,
);
const adm = await (await admin("/admin/state")).json();
check(
  "correct token, see queue",
  adm.queue?.length === 1 && !!adm.queue[0].addedBy,
);
A.clear();
await admin("/admin/ban", {
  method: "POST",
  body: JSON.stringify({ kind: "video", value: "ccccccccccc" }),
});
const banned = await A.waitFor(
  (m) => m.type === "state" && m.queueLength === 0,
);
check("ban a video", !!banned);
B.clear();
await sleep(3300);
B.send({ type: "add", url: "https://youtu.be/ccccccccccc" });
check(
  "banned video is blocked (BLOCKED)",
  (await B.waitFor((m) => m.type === "error"))?.code === "BLOCKED",
);
await admin("/admin/unban", {
  method: "POST",
  body: JSON.stringify({ kind: "video", value: "ccccccccccc" }),
});

console.log("Rate limit of admin access attempts");
let status = 0;
for (let i = 0; i < 15 && status !== 429; i++)
  status = (await admin("/admin/state", {}, "x" + i)).status;
check("too many attempts: 429", status === 429);
check(
  "...even with correct token once banned",
  (await admin("/admin/state")).status === 429,
);

A.ws.close();
B.ws.close();
console.log(failures === 0 ? "\n ok ✔" : `\n${failures} fail ✘`);
process.exit(failures === 0 ? 0 : 1);
