import { isoDurationToSeconds } from "../../shared/youtube";
import { isDev } from "./config";
import type { Env } from "./types";

export interface VideoInfo {
  videoId: string;
  title: string;
  channelId: string;
  categoryId: string;
  durationSec: number;
  embeddable: boolean;
  privacyStatus: string;
  live: boolean; //live videos are not allowed
  ageRestricted: boolean; //require a login
}

// null if video doesn't exist, exception in case of API error

export async function fetchVideo(
  env: Env,
  videoId: string,
): Promise<VideoInfo | null> {
  // if no API key video data is false
  if (!env.YOUTUBE_API_KEY) {
    if (!isDev(env)) throw new Error("missing YOUTUBE_API_KEY");
    return {
      videoId,
      title: `Video ${videoId}`,
      channelId: "mock-channel",
      categoryId: "10",
      durationSec: Number(env.DEV_MOCK_DURATION_SEC) || 120,
      embeddable: true,
      privacyStatus: "public",
      live: false,
      ageRestricted: false,
    };
  }

  const url = new URL("https://www.googleapis.com/youtube/v3/videos");
  url.searchParams.set("part", "snippet,contentDetails,status");
  url.searchParams.set("id", videoId);
  url.searchParams.set("key", env.YOUTUBE_API_KEY);

  const res = await fetch(url);
  if (!res.ok) throw new Error(`YouTube API ${res.status}`);
  const data = (await res.json()) as { items?: any[] };
  const item = data.items?.[0];
  if (!item) return null;

  return {
    videoId,
    title: String(item.snippet?.title ?? "Untitled"),
    channelId: String(item.snippet?.channelId ?? ""),
    categoryId: String(item.snippet?.categoryId ?? ""),
    durationSec: isoDurationToSeconds(
      String(item.contentDetails?.duration ?? ""),
    ),
    embeddable: item.status?.embeddable === true,
    privacyStatus: String(item.status?.privacyStatus ?? ""),
    live: (item.snippet?.liveBroadcastContent ?? "none") !== "none",
    ageRestricted:
      item.contentDetails?.contentRating?.ytRating === "ytAgeRestricted",
  };
}
