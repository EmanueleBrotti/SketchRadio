/**
 * entry point: captcha, then signed session cookie
 */
import { useEffect, useRef, useState } from "react";
import { createSession } from "./api";

let scriptPromise: Promise<void> | null = null;
function loadTurnstile(): Promise<void> {
  scriptPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src =
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Turnstile didn't load"));
    document.head.appendChild(s);
  });
  return scriptPromise;
}

export function Gate({
  siteKey,
  onPassed,
}: {
  siteKey: string | null;
  onPassed: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    // DEV_MODE: server doesn't require captcha
    if (!siteKey) {
      createSession(null).then((ok) =>
        ok ? !cancelled && onPassed() : setError("Server refused the session."),
      );
      return () => void (cancelled = true);
    }

    loadTurnstile()
      .then(() => {
        if (cancelled || !boxRef.current) return;
        const widgetId = window.turnstile!.render(boxRef.current, {
          sitekey: siteKey,
          callback: async (token) => {
            if (await createSession(token)) return onPassed();
            setError("Verification failed. Please try again.");
            window.turnstile!.reset(widgetId);
          },
          "error-callback": () =>
            setError("Error during verification. Please reload the page."),
        });
      })
      .catch(() =>
        setError(
          "Failed to load Turnstile. Please check your connection and reload the page.",
        ),
      );

    return () => void (cancelled = true);
  }, [siteKey, onPassed]);

  return (
    <main className="gate">
      <h1 className="wordmark">
        <span>Schizzo</span>Radio
      </h1>
      <p>Welcome to the Schizzo, just a few seconds...</p>
      <div ref={boxRef} />
      {error && (
        <p className="msg msg-error" role="alert">
          {error}
        </p>
      )}
    </main>
  );
}
