/**
 * Small client to test connections.
 * Connects with a device token, receives the state and prints the current track.
 *
 *   to run: SCHIZZO_URL=https://schizzoradio.schizzoradio.workers.dev/ SCHIZZO_TOKEN=(DEVICE_TOKEN) node scripts/device-listen.mjs
 *
 * To create a token (admin mode in bash)
 * export B=https://schizzoradio.schizzoradio.workers.dev/
 * export H="Authorization: Bearer (ADMIN_TOKEN)"
 * curl -s -X POST -H "$H" $B/admin/devices -d '{"name":"DEVICE-NAME"}'
 * {... ,"expiresInDays":(NUM_OF_DAYS)} to add an expiration in days
 */
import WebSocket from "ws";

const base = process.env.SCHIZZO_URL ?? "http://localhost:8787"; //in case the url is missing, it assumes you are testing locally
const token = process.env.DEVICE_TOKEN;

if (!token) {
  console.error("DEVICE_TOKEN is missing");
  process.exit(1);
}

let offset = 0; // server time - local time, used for different clocks.
let current = null; // usually { track, startedAt }
let lastKey = "";
let retry = 0;
let reconnectScheduled = false;

// FATAL errors: retrying is pointless (revoked/unknown token) or harmful
// (two scripts using the same token would kick each other out forever).
const fatal = (error) => {
  console.error(`${error}. Stopping.`);
  process.exit(1);
};

function reconnect() {
  if (reconnectScheduled) return;
  reconnectScheduled = true;
  const delay = Math.min(15_000, 1000 * 2 ** retry++) + Math.random() * 500; // exponential backoff in case of failed connection
  console.log(`reconnecting in ${(delay / 1000).toFixed(1)}s…`);
  setTimeout(() => {
    reconnectScheduled = false;
    connect();
  }, delay);
}

function connect() {
  const ws = new WebSocket(base.replace(/^http/, "ws") + "/api/ws", {
    headers: { Authorization: `Bearer ${token}` },
  });
  const send = (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));

  // Resyncs periodically because the server doesn't continue if left alone.
  // Also resyncs at the end of the track.
  let lastAsk = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    const ended =
      current &&
      now + offset > current.startedAt + current.track.durationSec * 1000 + 300;
    if ((ended && now - lastAsk > 2000) || now - lastAsk > 30_000) {
      lastAsk = now;
      send({ type: "resync" });
    }
  }, 1000);

  ws.on("open", () => {
    retry = 0;
    console.log("connected");
  });

  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type !== "state") return;
    offset = msg.serverNow - Date.now();
    current = msg.current;
    const key = `${current.track.videoId}@${current.startedAt}`;
    if (key === lastKey) return; // same track
    lastKey = key;
    const positionSec = Math.max(
      0,
      (Date.now() + offset - current.startedAt) / 1000,
    );

    // HERE the device knows the current track and the updated time
    console.log(
      `▶ ${current.track.title}  https://www.youtube.com/watch?v=${current.track.videoId}  (start at ${positionSec.toFixed(1)}s)`,
    );
    // ------------------------------------------------------------
  });

  ws.on("unexpected-response", (_req, res) => {
    clearInterval(timer);
    if (res.statusCode === 401)
      return fatal("Token invalid, revoked or expired (401)");
    res.resume(); // 429 and other errors: retry with backoff
    reconnect();
  });

  ws.on("close", (code) => {
    clearInterval(timer);
    if (code === 4001)
      return fatal("Another connection is using the same token (4001)");
    if (code === 4003) return fatal("Token revoked (4003)");
    reconnect(); // network down, server restarted…
  });

  ws.on("error", () => {}); // the error is always followed by "close"
}

connect();
