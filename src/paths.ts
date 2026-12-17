// Where the files the code reads at run time live: the SQL schemas, the web pages and the tracked profile template.
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SQL = fileURLToPath(new URL("./przetargi/", import.meta.url));
export const WEB = fileURLToPath(new URL("./przetargi/web/", import.meta.url));
export const PROFILE_EXAMPLE = fileURLToPath(new URL("../profile.example.toml", import.meta.url));
export const PANEL_DIST = fileURLToPath(new URL("../panel/dist/", import.meta.url)); // the built panel app (Vite)
