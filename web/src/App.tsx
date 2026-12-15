import { useCallback, useEffect, useState } from "react";
import { getConfig, hasSession } from "./api";
import { Gate } from "./Gate";
import { Radio } from "./Radio";

export default function App() {
  const [phase, setPhase] = useState<"loading" | "gate" | "radio">("loading");
  const [siteKey, setSiteKey] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const cfg = await getConfig();
      setSiteKey(cfg.turnstileSiteKey);
      setPhase((await hasSession()) ? "radio" : "gate"); // if cookie is valid, skip captcha
    })();
  }, []);

  const passed = useCallback(() => setPhase("radio"), []);
  const lost = useCallback(() => setPhase("gate"), []); // requires captcha again

  if (phase === "loading")
    return (
      <main className="gate">
        <p>Connecting to SchizzoRadio…</p>
      </main>
    );
  if (phase === "gate") return <Gate siteKey={siteKey} onPassed={passed} />;
  return <Radio onSessionLost={lost} />;
}
