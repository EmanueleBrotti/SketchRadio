/**
 * link checks for yt videos
 */

// Gli id video di YouTube sono sempre 11 caratteri di questo alfabeto.
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

const HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
]);

// estract video link from url, null if invalid
export function parseVideoId(input: string): string | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null; // not an url
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!HOSTS.has(url.hostname.toLowerCase())) return null;

  let candidate: string | null = null;
  if (url.hostname === "youtu.be") {
    candidate = url.pathname.slice(1).split("/")[0] ?? null;
  } else if (url.pathname === "/watch") {
    candidate = url.searchParams.get("v");
  } else {
    const m = url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/);
    candidate = m ? m[1] : null;
  }
  return candidate && VIDEO_ID.test(candidate) ? candidate : null;
}

// converts ISO 8601 duration to seconds. Returns 0 if invalid.
export function isoDurationToSeconds(iso: string): number {
  const m = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return 0;
  const [, d, h, min, s] = m.map((x) => (x ? parseInt(x, 10) : 0));
  return d * 86400 + h * 3600 + min * 60 + s;
}
