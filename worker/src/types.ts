export interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;

  SESSION_SECRET: string;
  YOUTUBE_API_KEY?: string;
  TURNSTILE_SECRET?: string;
  ADMIN_TOKEN?: string;

  TURNSTILE_SITE_KEY?: string;
  ALLOWED_ORIGINS?: string;

  DEV_MODE?: string; // "true" bypasses checks and yt api
  DEV_MOCK_DURATION_SEC?: string;
  DEV_FALLBACK_DURATION_SEC?: string;

  [key: string]: unknown;
}

// complete track, saved in storage
export interface Track {
  id: number;
  videoId: string;
  title: string;
  channelId: string;
  durationSec: number;
  addedBy: string; // id anonymous session
  addedAt: number;
}
