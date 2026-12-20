import type { Env } from "./types";

/**
 * Fallback track when the queue is empty
 */
export const FALLBACK = {
  videoId: "KBtk5FUeJbk",
  title: "Sub Urban - Cradles",
  channelId: "fallback",
  durationSec: 218,
};

//Intermission tracks
export const INTERMISSIONS = [
  {
    videoId: "nS4V7UGVQ-g",
    title: "SchizzoRadio - Intermission",
    channelId: "fallback",
    durationSec: 5,
  },
  {
    videoId: "pd_8xDkTxK4",
    title: "SchizzoRadio - Intermission",
    channelId: "fallback",
    durationSec: 5,
  },
  {
    videoId: "WoLrmBJwE9k",
    title: "SchizzoRadio - Intermission",
    channelId: "fallback",
    durationSec: 2,
  },
  {
    videoId: "OksnJLklLFo",
    title: "SchizzoRadio - Intermission",
    channelId: "fallback",
    durationSec: 6,
  },
];

export const LIMITS = {
  // allowed track duration
  MIN_DURATION_SEC: 30,
  MAX_DURATION_SEC: 600,

  // max queue cap, queue sent to clients
  QUEUE_SAFETY_CAP: 5000,
  QUEUE_PUBLIC_SIZE: 50,

  // cooldown after adding a track: a fraction of its duration, with a minimum
  ADD_COOLDOWN_FACTOR: 0.5,
  ADD_COOLDOWN_MIN_SEC: 30,

  // failed attempt cooldown
  FAIL_COOLDOWN_BASE_SEC: 15,
  FAIL_COOLDOWN_MAX_SEC: 300,

  // attempts each hour
  IP_ATTEMPTS_PER_HOUR: 120,
  // admin attempts each hour
  ADMIN_FAILS_PER_HOUR: 10,
  // wrong (but well-formed) device tokens each hour, per IP
  DEVICE_FAILS_PER_HOUR: 20,

  // votes to skip current track
  SKIP_PERCENT: 0.3,
  SKIP_MIN_VOTES: 2,
  SKIP_MAX_VOTES: 5,

  // session duration
  SESSION_TTL_SEC: 6 * 3600,

  // intermissions. Both values are PERCENTAGES (0-100).
  // STARTING: resets after an intermession plays
  // INCREMENTAL: added every time a regular track starts.
  INTERMISSION_STARTING_FACTOR: 0,
  INTERMISSION_INCREMENTAL_FACTOR: 2,
} as const;

export type Limits = { -readonly [K in keyof typeof LIMITS]: number };

// limits, overrideable via ENV vars for testing
export function getLimits(env: Env): Limits {
  const out = { ...LIMITS } as Limits;
  for (const key of Object.keys(LIMITS) as (keyof Limits)[]) {
    const raw = env[key];
    if (
      typeof raw === "string" &&
      raw.trim() !== "" &&
      !Number.isNaN(Number(raw))
    ) {
      out[key] = Number(raw);
    }
  }
  return out;
}

// get fallback video
export function getFallback(env: Env) {
  const override = Number(env.DEV_FALLBACK_DURATION_SEC);
  return env.DEV_MODE === "true" && override > 0
    ? { ...FALLBACK, durationSec: override }
    : FALLBACK;
}

// get intermissions
export function getIntermissions(env: Env) {
  return INTERMISSIONS;
}

export const isDev = (env: Env) => env.DEV_MODE === "true";
