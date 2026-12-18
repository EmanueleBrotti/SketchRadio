import { useEffect, useState } from "react";
import { parseVideoId } from "../../shared/youtube";
import {
  FALLBACK_TRACK_ID,
  INTERMISSION_TRACK_ID,
  type NowPlaying,
  type PublicTrack,
} from "../../shared/protocol";
import { fmtDuration, useTick } from "./hooks";
import { Player } from "./Player";
import { useRadio, type Notice } from "./useRadio";

export function Radio({ onSessionLost }: { onSessionLost: () => void }) {
  const radio = useRadio(true, onSessionLost);
  const { room } = radio;
  const now = useTick(500);

  // reminds votes for skipping tracks
  const [votedFor, setVotedFor] = useState("");

  if (!room)
    return (
      <main className="gate">
        <p>Connecting to SchizzoRadio…</p>
      </main>
    );

  const { current } = room;
  // nothing to skip: fallback with an empty queue, or an intermission
  const unskippable =
    current.track.id === INTERMISSION_TRACK_ID ||
    (current.track.id === FALLBACK_TRACK_ID && room.queueLength === 0);
  const key = `${current.track.videoId}@${current.startedAt}`;
  const serverNow = radio.serverNow();
  const elapsed = Math.min(
    current.track.durationSec,
    Math.max(0, (serverNow - current.startedAt) / 1000),
  );

  return (
    <main className="radio">
      <header className="top">
        <h1 className="wordmark">
          <span>Schizzo</span>Radio
        </h1>
        <p className="live">
          <i className={radio.connected ? "dot on" : "dot"} />
          {radio.connected ? "on air" : "reconnecting"} · {room.listeners}{" "}
          {room.listeners === 1 ? "listener" : "listeners"}
        </p>
      </header>

      <section className="left">
        <Player
          current={current}
          getServerNow={radio.serverNow}
          requestResync={radio.resync}
        />

        <div className="nowplaying">
          <h2 title={current.track.title}>{current.track.title}</h2>
          {current.track.id === FALLBACK_TRACK_ID && (
            <p className="hint">Queue is empty, add a new track!</p>
          )}
          <div className="bar" aria-hidden>
            <div
              style={{
                width: `${(elapsed / current.track.durationSec) * 100}%`,
              }}
            />
          </div>
          <div className="row">
            <span>
              {fmtDuration(elapsed)} / {fmtDuration(current.track.durationSec)}
            </span>
            <button
              className="btn-quiet"
              disabled={votedFor === key || unskippable}
              onClick={() => {
                setVotedFor(key);
                radio.voteSkip();
              }}
            >
              {votedFor === key ? "You Voted" : "Vote to Skip"} (
              {room.skip.votes}/{room.skip.needed})
            </button>
          </div>
        </div>

        <AddForm
          onAdd={radio.addTrack}
          cooldownUntil={radio.cooldownUntil}
          now={now}
          notice={radio.notice}
        />
      </section>

      <QueueList
        queue={room.queue}
        total={room.queueLength}
        current={current}
        serverNow={serverNow}
      />
    </main>
  );
}

function AddForm({
  onAdd,
  cooldownUntil,
  now,
  notice,
}: {
  onAdd: (url: string) => void;
  cooldownUntil: number;
  now: number;
  notice: Notice | null;
}) {
  const [url, setUrl] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const remainingMs = Math.max(0, cooldownUntil - now);

  const [showNotice, setShowNotice] = useState(false);

  // when track is added, clear the fields
  useEffect(() => {
    if (notice?.kind === "ok") {
      setUrl("");
    }
    setShowNotice(true);
    const t = setTimeout(() => setShowNotice(false), 5000);
    return () => clearTimeout(t);
  }, [notice?.id]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    // local url parse
    if (!parseVideoId(url))
      return setLocalError(
        "This doesn't look like a YouTube or YouTube Music link.",
      );
    setLocalError(null);
    onAdd(url);
  }

  return (
    <form className="add" onSubmit={submit}>
      <label htmlFor="url">Add a track</label>
      <div className="row">
        <input
          id="url"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setLocalError(null);
          }}
          placeholder="Paste a YouTube or YouTube Music link"
          autoComplete="off"
        />
        <button disabled={remainingMs > 0 || url.trim() === ""}>
          Add to Queue
        </button>
      </div>
      <div aria-live="polite">
        {remainingMs > 0 && (
          <p className="hint">
            You can add another track in {fmtDuration(remainingMs / 1000)}.
          </p>
        )}
        {localError && showNotice && (
          <p className="msg msg-error">{localError}</p>
        )}
        {!localError && notice && showNotice && (
          <p className={`msg msg-${notice.kind}`} key={notice.id}>
            {notice.text}
          </p>
        )}
      </div>
    </form>
  );
}

function QueueList({
  queue,
  total,
  current,
  serverNow,
}: {
  queue: PublicTrack[];
  total: number;
  current: NowPlaying;
  serverNow: number;
}) {
  let waitSec = Math.max(
    0,
    (current.startedAt + current.track.durationSec * 1000 - serverNow) / 1000,
  );

  return (
    <aside className="queue">
      <h2>Queue {total > 0 && <small>({total})</small>}</h2>
      {total === 0 ? (
        <p className="hint">Queue is empty, add a new track!</p>
      ) : (
        <ol>
          {queue.map((t) => {
            const eta = Math.ceil(waitSec / 60);
            waitSec += t.durationSec;
            return (
              <li key={t.id}>
                <span className="t" title={t.title}>
                  {t.title}
                </span>
                <span className="m">
                  {fmtDuration(t.durationSec)} ·{" "}
                  {eta <= 1 ? "in a few moments" : `in ~${eta} mins`}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {total > queue.length && (
        <p className="hint">…and other {total - queue.length} songs</p>
      )}
    </aside>
  );
}
