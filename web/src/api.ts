export async function getConfig(): Promise<{
  turnstileSiteKey: string | null;
}> {
  const res = await fetch("/api/config");
  return res.json();
}

export async function hasSession(): Promise<boolean> {
  try {
    const res = await fetch("/api/session");
    return ((await res.json()) as { ok: boolean }).ok;
  } catch {
    return false;
  }
}

export async function createSession(token: string | null): Promise<boolean> {
  const res = await fetch("/api/session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  return res.ok;
}
