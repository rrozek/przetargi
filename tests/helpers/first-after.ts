// Teardown that must run before tests/helpers/db.ts drops this file's database: root `after` hooks run in the order
// they were registered, so a test file imports this module before any helper that registers its own.
import { after } from "node:test";

const closers: (() => Promise<unknown>)[] = [];

after(async () => {
  for (const close of closers.reverse()) await close();
});

/** Runs `close` when the file's tests end, before the database is dropped (last registered, first run). */
export function closeFirst(close: () => Promise<unknown>): void {
  closers.push(close);
}
