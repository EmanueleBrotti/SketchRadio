import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ClientMessage,
  NowPlaying,
  PublicTrack,
  ServerMessage,
  SkipInfo,
} from "../../shared/protocol";
import { hasSession } from "./api";

export interface RoomState {
  current: NowPlaying;
  queue: PublicTrack[];
  queueLength: number;
  listeners: number;
  skip: SkipInfo;
}

export interface Notice {
  id: number;
  kind: "ok" | "error";
  text: string;
}

const RESYNC_EVERY_MS = 30_000;

export function useRadio(enabled: boolean, onSessionLost: () => void) {
  const [connected, setConnected] = useState(false);
  const [room, setRoom] = useState<RoomState | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0); // local timestamp
  const [notice, setNotice] = useState<Notice | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const offsetRef = useRef(0); // serverNow - Date.now()
  const noticeId = useRef(0);
  const sessionLostRef = useRef(onSessionLost);
  sessionLostRef.current = onSessionLost;

  const send = useCallback((msg: ClientMessage) => {
    if (wsRef.current?.readyState === WebSocket.OPEN)
      wsRef.current.send(JSON.stringify(msg));
  }, []);

  const serverNow = useCallback(() => Date.now() + offsetRef.current, []);

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let retry = 0;
    let reconnectTimer: number | undefined;

    const say = (kind: Notice["kind"], text: string) =>
      setNotice({ id: ++noticeId.current, kind, text });

    function handle(msg: ServerMessage) {
      switch (msg.type) {
        case "state":
          offsetRef.current = msg.serverNow - Date.now();
          setRoom({
            current: msg.current,
            queue: msg.queue,
            queueLength: msg.queueLength,
            listeners: msg.listeners,
            skip: msg.skip,
          });
          break;
        case "meta":
          setRoom((r) =>
            r ? { ...r, listeners: msg.listeners, skip: msg.skip } : r,
          );
          break;
        case "cooldown":
          setCooldownUntil(Date.now() + msg.remainingMs);
          break;
        case "added":
          say("ok", `Added to the queue: ${msg.title}`);
          break;
        case "error":
          say("error", msg.message);
          if (msg.retryAfterMs) setCooldownUntil(Date.now() + msg.retryAfterMs);
          break;
      }
    }

    function connect() {
      const proto = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${proto}://${location.host}/api/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        retry = 0;
        setConnected(true);
      };
      ws.onmessage = (ev) => handle(JSON.parse(ev.data) as ServerMessage);
      ws.onclose = async () => {
        setConnected(false);
        if (stopped) return;
        if (!(await hasSession())) return sessionLostRef.current();
        reconnectTimer = window.setTimeout(
          connect,
          Math.min(15_000, 1000 * 2 ** retry++) + Math.random() * 500,
        );
      };
    }

    connect();
    const periodic = window.setInterval(
      () => send({ type: "resync" }),
      RESYNC_EVERY_MS,
    );
    const onVisible = () =>
      document.visibilityState === "visible" && send({ type: "resync" });
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      stopped = true;
      clearTimeout(reconnectTimer);
      clearInterval(periodic);
      document.removeEventListener("visibilitychange", onVisible);
      wsRef.current?.close();
    };
  }, [enabled, send]);

  return {
    connected,
    room,
    cooldownUntil,
    notice,
    serverNow,
    addTrack: (url: string) => send({ type: "add", url }),
    voteSkip: () => send({ type: "voteSkip" }),
    resync: useCallback(() => send({ type: "resync" }), [send]),
  };
}
