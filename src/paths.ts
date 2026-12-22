// Where the files the code reads at run time live: the SQL schemas, the web pages and the tracked profile template.
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SQL = fileURLToPath(new URL("./sql/", import.meta.url));
export const WEB = fileURLToPath(new URL("./web/", import.meta.url));
// what differs between the two sites in words and document versions (ADR 0008): the auth service's file (src/products.ts imports it)
export const PRODUCTS_JSON = fileURLToPath(new URL("../auth/src/products.json", import.meta.url));
export const PROFILE_EXAMPLE = fileURLToPath(new URL("../profile.example.toml", import.meta.url));
export const PANEL_DIST = fileURLToPath(new URL("../panel/dist/", import.meta.url)); // the built panel app (Vite)
export const CARDS_VIEW = fileURLToPath(new URL("../panel/karty/dist/index.html", import.meta.url)); // the built card list (Vite)
