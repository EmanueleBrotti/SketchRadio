declare namespace YT {
  class Player {
    constructor(el: HTMLElement, opts: unknown);
    loadVideoById(opts: { videoId: string; startSeconds?: number }): void;
    playVideo(): void;
    seekTo(seconds: number, allowSeekAhead: boolean): void;
    getCurrentTime(): number; //-1: not started, 0: ended, 1: playing, 2: paused, 3: buffering, 5: in queue
    getPlayerState(): number;
    mute(): void;
    unMute(): void;
    isMuted(): boolean;
    setVolume(volume: number): void;
    destroy(): void;
  }
}

interface Window {
  YT?: typeof YT;
  onYouTubeIframeAPIReady?: () => void;
  turnstile?: {
    render(
      el: HTMLElement,
      opts: {
        sitekey: string;
        callback: (token: string) => void;
        "error-callback"?: () => void;
      },
    ): string;
    reset(widgetId?: string): void;
  };
}
