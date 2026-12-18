/**
 * comunication protocols
 */

// ids of the tracks that are NOT in the queue (queue tracks always have id > 0)
export const FALLBACK_TRACK_ID = 0; // plays when the queue is empty
export const INTERMISSION_TRACK_ID = -1; // short jingle between two tracks

//client side track
export interface PublicTrack {
  id: number;
  videoId: string;
  title: string;
  durationSec: number;
}

// current track
export interface NowPlaying {
  track: PublicTrack;
  startedAt: number;
}

// votes needed to skip the track
export interface SkipInfo {
  votes: number;
  needed: number;
}

// ───────────────────────── Client → Server ─────────────────────────

export type ClientMessage =
  | { type: "add"; url: string } // add a track
  | { type: "voteSkip" } // skip track
  | { type: "resync" }; // requests updated status

// ───────────────────────── Server → Client ─────────────────────────

export type ErrorCode =
  | "INVALID_LINK" // non a valid yt link
  | "NOT_MUSIC" // not music, not actually an hard check
  | "UNAVAILABLE" // video doesn't exist
  | "AGE_RESTRICTED"
  | "TOO_SHORT" //used to avoid spam
  | "TOO_LONG"
  | "BLOCKED" // in case admins prevent some kind of content
  | "COOLDOWN"
  | "RATE_LIMITED" // too many attempts at the same ip
  | "BANNED"
  | "QUEUE_FULL" // queue is full
  | "ALREADY_VOTED"
  | "API_ERROR" // youtube api error
  | "FORBIDDEN" // the device can't do this kind of action
  | "BAD_REQUEST";

export type ServerMessage =
  | {
      type: "state";
      current: NowPlaying;
      serverNow: number; //server time to calculate offset
      queue: PublicTrack[]; //just a small part of the queue, to not overload clients
      queueLength: number;
      listeners: number;
      skip: SkipInfo;
    }
  | { type: "meta"; listeners: number; skip: SkipInfo }
  | { type: "cooldown"; remainingMs: number }
  | { type: "added"; title: string }
  | { type: "error"; code: ErrorCode; message: string; retryAfterMs?: number };
