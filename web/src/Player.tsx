/**
 * YT player, controlled by the server.
 */
import { useEffect, useRef, useState } from "react";
import type { NowPlaying } from "../../shared/protocol";

const DRIFT_TOLERANCE_S = 2.5;
const PLAYING = 1;
const PAUSED = 2;
const CUED = 5;

let apiPromise: Promise<void> | null = null;

function loadYouTubeApi(): Promise<void> {
  apiPromise ??= new Promise((resolve) => {
    if (window.YT?.Player) return resolve();
    window.onYouTubeIframeAPIReady = () => resolve();
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    document.head.appendChild(s);
  });
  return apiPromise;
}

interface Props {
  current: NowPlaying;
  getServerNow: () => number;
  requestResync: () => void;
}

export function Player({ current, getServerNow, requestResync }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<YT.Player | null>(null);
  const [ready, setReady] = useState(false);
  const [needsClick, setNeedsClick] = useState(false); // audio is disabled, or autoplay is blocked
  const [broken, setBroken] = useState(false); // video is broken

  const latest = useRef({ current, getServerNow, requestResync });
  latest.current = { current, getServerNow, requestResync };

  // create video player once
  useEffect(() => {
    let cancelled = false;
    loadYouTubeApi().then(() => {
      if (cancelled || !hostRef.current) return;
      const mount = document.createElement("div");
      hostRef.current.appendChild(mount);
      playerRef.current = new window.YT!.Player(mount, {
        width: "100%",
        height: "100%",
        playerVars: {
          autoplay: 1,
          controls: 0,
          disablekb: 1,
          fs: 0,
          rel: 0,
          playsinline: 1,
          iv_load_policy: 3,
        },
        events: {
          onReady: () => {
            if (!(navigator as any).userActivation?.hasBeenActive)
              playerRef.current?.mute();
            setReady(true);
          },
          onError: () => setBroken(true),
        },
      });
    });
    return () => {
      cancelled = true;
      playerRef.current?.destroy();
      playerRef.current = null;
    };
  }, []);

  // for each new track, sync the video
  const key = `${current.track.videoId}@${current.startedAt}`;
  useEffect(() => {
    const p = playerRef.current;
    if (!p || !ready) return;
    const elapsed = (getServerNow() - current.startedAt) / 1000;
    if (elapsed >= current.track.durationSec) return requestResync();
    setBroken(false);
    p.loadVideoById({
      videoId: current.track.videoId,
      startSeconds: Math.max(0, elapsed),
    });
  }, [key, ready]);

  // 3) every second, correct the drift
  useEffect(() => {
    if (!ready) return;
    let lastResync = 0;
    const id = setInterval(() => {
      const p = playerRef.current;
      if (!p) return;
      const { current, getServerNow, requestResync } = latest.current;
      const now = getServerNow();
      const elapsed = (now - current.startedAt) / 1000;
      const state = p.getPlayerState();

      setNeedsClick(p.isMuted() || (state !== PLAYING && state !== 3)); // 3 = buffering

      //if (state === PAUSED || state === CUED) p.playVideo(); //avoids pauses
      if (
        state === PLAYING &&
        elapsed < current.track.durationSec &&
        Math.abs(p.getCurrentTime() - elapsed) > DRIFT_TOLERANCE_S
      ) {
        p.seekTo(elapsed, true);
      }
      if (
        elapsed * 1000 > current.track.durationSec * 1000 + 400 &&
        Date.now() - lastResync > 2000
      ) {
        lastResync = Date.now();
        requestResync();
      }
    }, 1000);
    return () => clearInterval(id);
  }, [ready]);

  const enableAudio = () => {
    const p = playerRef.current;
    if (!p) return;
    p.unMute();
    p.setVolume(volume);
    p.playVideo();
    p.seekTo(Math.max(0, (getServerNow() - current.startedAt) / 1000), true);
    setNeedsClick(false);
  };

  const [volume, setVolume] = useState(80);
  const handleVolumeChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const newVolume = Number(event.target.value);

    setVolume(newVolume);
    playerRef.current?.setVolume(newVolume);
  };

  const toggleMute = () => {
    const newVolume = volume === 0 ? 80 : 0;

    setVolume(newVolume);
    playerRef.current?.setVolume(newVolume);
  };

  return (
    <>
      <div className="player">
        <div className="player-frame" ref={hostRef} />
        {needsClick && !broken && (
          <button className="player-overlay" onClick={enableAudio}>
            Join the Schizzo.
          </button>
        )}
        {broken && (
          <p className="player-broken">
            This video is broken, vote to skip it.
          </p>
        )}
      </div>

      <div className="volumeBox">
        <button
          type="button"
          onClick={toggleMute}
          aria-label={volume === 0 ? "Unmute" : "Mute"}>
          {volume === 0 ? "🔇" : "🔊"}
        </button>
        <input
          type="range"
          min="0"
          max="100"
          value={volume}
          onChange={handleVolumeChange}
        />
      </div>
    </>
  );
}
