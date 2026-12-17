/**
 * End-to-end test for device tokens. Same setup as smoke.mjs: start the Worker first.
 *
 *   cd worker
 *   npx wrangler dev --var DEV_MODE:true --var SESSION_SECRET:test --var ADMIN_TOKEN:admin
 *   npm run smoke:devices        (from another terminal)
 *
 * The test ends by deliberately locking the device-auth rate limit for this IP:
 * restart `wrangler dev` before running it again.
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

/** WebSocket client with a message queue to search in. */
function connect(headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL, { headers });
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
      closed: new Promise((res) => ws.on("close", (code) => res(code))),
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
      reject(Object.assign(new Error("rejected"), { status: res.statusCode })),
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
const post = (path, body) =>
  admin(path, { method: "POST", body: JSON.stringify(body) });
const createDevice = (body) =>
  post("/admin/devices", body).then((r) => r.json());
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
const hex = () =>
  [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

// ───────────────────────────────────────────────────────────────

console.log("Setup: two people listening");
const cookieA = await cookieOf();
const cookieB = await cookieOf();
const A = await connect({ Cookie: cookieA });
const B = await connect({ Cookie: cookieB });
await A.waitFor((m) => m.type === "state");
await B.waitFor((m) => m.type === "state");

console.log("Admin endpoints");
check(
  "device creation requires the admin token",
  (await fetch(`${BASE}/admin/devices`, { method: "POST" })).status === 401,
);
const created = await createDevice({ name: "device-test" });
check(
  "admin creates a device and gets the token (once)",
  created.token?.startsWith("srd_") && !!created.id,
);

console.log("Connecting as a device");
const bearer = { Authorization: `Bearer ${created.token}` };
const D = await connect(bearer);
const dState = await D.waitFor((m) => m.type === "state");
check("the device receives the state, without cookie or captcha", !!dState);
check(
  "...and does NOT count as a listener (2 people)",
  dState?.listeners === 2,
);
D.clear();
D.send({ type: "add", url: "https://youtu.be/eeeeeeeeeee" });
check(
  "the device cannot add tracks (FORBIDDEN)",
  (await D.waitFor((m) => m.type === "error"))?.code === "FORBIDDEN",
);
D.clear();
D.send({ type: "voteSkip" });
check(
  "...nor vote (FORBIDDEN)",
  (await D.waitFor((m) => m.type === "error"))?.code === "FORBIDDEN",
);
D.clear();
D.send({ type: "resync" });
check(
  "...but it can ask for a resync",
  !!(await D.waitFor((m) => m.type === "state")),
);

const list = await (await admin("/admin/devices")).json();
const entry = list.devices.find((d) => d.id === created.id);
check(
  "the list shows it connected, without hash or token",
  entry?.connected === true &&
    !("token_hash" in entry) &&
    !JSON.stringify(list).includes(created.token),
);

console.log("One token, one connection");
const D2 = await connect(bearer);
check(
  "a second connection closes the first (4001)",
  (await Promise.race([D.closed, sleep(3000).then(() => "timeout")])) === 4001,
);
await D2.waitFor((m) => m.type === "state");
// Like a real device (the example script sends a resync after 1 s). Locally, with `wrangler dev`, a
// client that has sent nothing yet only sees a server-side close with a long delay: check production too.
D2.send({ type: "resync" });
await sleep(300);

console.log("Revoking");
const rev = await post("/admin/devices/revoke", { id: created.id });
check("revoke: ok", rev.status === 200);
const code = await Promise.race([D2.closed, sleep(3000).then(() => "timeout")]);
check(
  "...the active connection closes immediately (4003)",
  code === 4003,
  `(got: ${code})`,
);
check(
  "...and can't reconnect (401)",
  (await connect(bearer).catch((e) => e)).status === 401,
);
check(
  "revoking twice: 404",
  (await post("/admin/devices/revoke", { id: created.id })).status === 404,
);

console.log("Expiry and header spoofing");
const short = await createDevice({
  name: "expires fast",
  expiresInDays: 0.00002,
}); // ~2 seconds
await sleep(2600);
check(
  "expired token: 401",
  (await connect({ Authorization: `Bearer ${short.token}` }).catch((e) => e))
    .status === 401,
);
const spoof = await connect({
  Cookie: cookieA,
  "x-device-hash": "deadbeef",
}).catch((e) => e);
check("internal x-device-hash header from a client is ignored", !!spoof.ws);
spoof.ws?.close();

console.log("Brute force protection");
check(
  "malformed token: 401 right away",
  (await connect({ Authorization: "Bearer srd_fake" }).catch((e) => e))
    .status === 401,
);
const seen = {};
for (let i = 0; i < 25; i++) {
  const s = (
    await connect({ Authorization: `Bearer srd_${hex()}` }).catch((e) => e)
  ).status;
  seen[s] = (seen[s] ?? 0) + 1;
}
// Every failed device auth from this IP counts, including the revoked and expired tokens above.
check(
  "wrong well-formed tokens get 401 until the limit (20/hour), then 429",
  seen[401] > 0 && seen[401] <= 20 && seen[429] > 0,
  JSON.stringify(seen),
);
const fresh = await createDevice({ name: "after lockout" });
check(
  "...even a correct token is blocked while the IP is locked (429)",
  (await connect({ Authorization: `Bearer ${fresh.token}` }).catch((e) => e))
    .status === 429,
);

A.ws.close();
B.ws.close();
console.log(failures === 0 ? "\nAll good ✔" : `\n${failures} checks failed ✘`);
process.exit(failures === 0 ? 0 : 1);
