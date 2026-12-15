import { mkdirSync } from "node:fs";
mkdirSync(new URL("../../web/dist", import.meta.url), { recursive: true });
