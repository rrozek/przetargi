// Schema `app`, the per-user data (ADR 0001 § 2.1, H1): the one reader and writer of `app.*` (app.tool_call's calls
// also in telemetry.ts). `new UserStore(conn, userId, now)` binds every statement to one user; the user id comes only
// from the caller's token, never from request input. Callers validate before a write (`profile.validate`,
// `profile.checkFeedback`, the card answer's schema), not here. Write times are the caller's `now` (tests pin it).
import { randomBytes } from "node:crypto";
import * as db from "./db.ts";
import { logFailure } from "./log.ts";
import { MARKET, type Market, MARKET_SCHEMA } from "./market.ts";
import { PRODUCTS, type ProductId } from "./products.ts";
import { type Feedback, type Folded, foldFeedback, mergeFeedback, type Profile } from "./profile.ts";

export const USER_LOCK = 0x75736572; // pg_advisory_xact_lock(USER_LOCK, hashtext(user_id)): a write against `delete`
export const PROFILE_VERSIONS = 20; // stored versions of one user's profile; older ones are dropped on save
export const DOSSIER_VERSIONS = 5; // the same for the company dossier (ADR 0003)
export const MAX_APPLICATIONS = 30; // grant applications of one user (ADR 0007)
export const MAX_ITEMS = 300; // questions and requirements of one application
export const MAX_BIDS = 200; // tracked tenders of one user (soft, like MAX_RATED)
export const MAX_BID_LINES = 100; // lines of one tracked tender

/** A write past a per-user cap; the message is Polish, for the agent. */
export class Capped extends Error {}

/** The user was deleted (`przetargi delete-user`): a still-valid token stores nothing (review 10 M4). */
export class Deleted extends Error {}

/** Runs `fn` inside the caller's open transaction, else in its own (`db.tx`): a store write called from a caller's
 * transaction (a re-judgement under `cardSetLocked`, a test's rolled-back connection) joins it. */

/** True for a user `delete-user` erased (app.deleted_user, written only by the owner role). */
export async function deleted(c: db.Queryable, userId: string): Promise<boolean> {
  return (await db.one(c, "SELECT 1 FROM app.deleted_user WHERE sub = $1", [userId])) !== undefined;
}

export { PRODUCTS, type ProductId };

/** Whether the account may use `product` (S1): app.join writes the row at sign-up, the auth service's role only. */
export async function hasAccess(c: db.Queryable, userId: string, product: ProductId): Promise<boolean> {
  return (await db.one<{ has: boolean }>(c, "SELECT app.has_access($1, $2) AS has", [userId, product]))!.has;
}

/** A one-time code for `product` sent to `email`, returned once; only its sha256 is stored. It opens one account under
 * any email: the auth hook hashes what the person types, marks the row used and writes the account's email into it. */
export async function invite(c: db.Conn, email: string, product: ProductId): Promise<string> {
  const code = randomBytes(16).toString("base64url");
  // hashed and normalised by app.sql's functions, the ones the auth hook calls (one implementation of the rule)
  await c.query("SELECT app.add_invite($1, $2, $3)", [code, email, product]);
  return code;
}

/** Deletes the unused invite `code` (`deploy/invite.sh`, when its e-mail was not sent): no valid code is left that
 * nobody received. Returns whether a row was deleted. */
export async function revokeInvite(c: db.Conn, code: string): Promise<boolean> {
  const r = await c.query("DELETE FROM app.invite WHERE code_hash = app.invite_hash($1) AND used_at IS NULL", [code]);
  return r.rowCount === 1;
}

/** Deletes the unused codes sent to `email` (a code is a bearer token, and the owner never sees it): the number
 * deleted. A used row holds the account's email and goes with the account. */
export async function revokeInvitesOf(c: db.Conn, email: string): Promise<number> {
  const r = await c.query("DELETE FROM app.invite WHERE email = app.invite_email($1) AND used_at IS NULL", [email]);
  return r.rowCount ?? 0;
}

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

const REPORT_UPSERT = "INSERT INTO app.report(user_id, profile_version, md, at) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id) " +
  "DO UPDATE SET profile_version = EXCLUDED.profile_version, md = EXCLUDED.md, at = EXCLUDED.at";

/** The queued auth mails to send now, oldest first, deleted in the same statement (`przetargi mail-outbox`, contract
 * in deploy/mail-outbox.sh): a row another run holds is skipped, a row older than one hour at `now` (its reset link
 * has expired) is deleted without being returned. */
export async function drainMailOutbox(c: db.Queryable, now: string): Promise<Mail[]> {
  return db.rows<Mail>(
    c,
    `WITH gone AS (DELETE FROM app.mail_outbox WHERE id IN (SELECT id FROM app.mail_outbox FOR UPDATE SKIP LOCKED)
       RETURNING id, address, subject, text, html, at)
     SELECT address AS "to", subject, text, html FROM gone WHERE at >= $1::timestamptz - interval '1 hour' ORDER BY id`,
    [now],
  );
}

export interface Version<T> {
  version: number;
  doc: T;
}

export interface ProfileVersion {
  version: number;
  doc: Profile;
  author: string | null;
  at: string;
}

export interface Answer {
  answer: unknown;
  client: string;
  at: string;
}

export interface CardSet {
  run_id: string;
  doc: unknown;
  reasons: unknown;
}

type Versioned = "profile" | "dossier" | "grant_company";

/** A grant application as stored: `snapshot` and `form` are grants/service.ts's. */
export interface GrantApplication {
  call_key: string;
  snapshot: unknown;
  status: string;
  form: unknown;
  at: string;
}

export class UserStore {
  readonly conn: db.Conn;
  readonly userId: string;
  /** Every write's time: the call's `now` (the clock is read only in src/cli.ts and src/server.ts). */
  readonly at: string;

  constructor(conn: db.Conn, userId: unknown, now: Temporal.Instant) {
    if (typeof userId !== "string" || !userId) throw new TypeError("UserStore needs a non-empty user id"); // H2: no shared bucket
    this.conn = conn;
    this.userId = userId;
    this.at = now.toString();
  }

  /** Inside a write's transaction: wait out a running `delete` (shared lock; `exclusive` also serialises this user's
   * writers), then refuse a deleted user. Either the write commits before `delete` (which then erases it) or it sees
   * the tombstone. */
  private async alive(exclusive = false): Promise<void> {
    const lock = exclusive ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
    await this.conn.query(`SELECT ${lock}($1, hashtext($2))`, [USER_LOCK, this.userId]);
    if (await deleted(this.conn, this.userId)) throw new Deleted(this.userId);
  }

  private write(sql: string, args: unknown[] = []) {
    return db.tx(this.conn, async () => {
      await this.alive();
      return this.conn.query(sql, [this.userId, ...args]);
    });
  }

  private latest<T>(table: Versioned): Promise<Version<T> | undefined> {
    return db.one(this.conn, `SELECT version, doc FROM app.${table} WHERE user_id = $1 ORDER BY version DESC LIMIT 1`, [
      this.userId,
    ]);
  }

  /** A new version of a versioned document: max + 1 of this user's, under the user's exclusive lock (I17: 1..n
   * without gaps); the newest `keep` stay. Returns its number. */
  private saveVersion(table: Versioned, doc: unknown, keep: number, author: string | null = null): Promise<number> {
    return this.saveNext(table, async () => doc, keep, author);
  }

  /** A new version made from the stored one under the user's lock. */
  private saveNext(table: Versioned, next: () => Promise<unknown>, keep: number, author: string | null = null): Promise<number> {
    return db.tx(this.conn, async () => {
      await this.alive(true);
      const doc = await next();
      const r = await db.one<{ version: number }>(
        this.conn,
        table === "profile"
          ? `INSERT INTO app.profile(user_id, version, doc, at, author)
             SELECT $1, coalesce(max(version), 0) + 1, $2, $3, $4 FROM app.profile WHERE user_id = $1 RETURNING version`
          : `INSERT INTO app.${table}(user_id, version, doc, at)
             SELECT $1, coalesce(max(version), 0) + 1, $2, $3 FROM app.${table} WHERE user_id = $1 RETURNING version`,
        table === "profile" ? [this.userId, JSON.stringify(doc), this.at, author] : [this.userId, JSON.stringify(doc), this.at],
      );
      await this.conn.query(
        `DELETE FROM app.${table} WHERE user_id = $1 AND version NOT IN
         (SELECT version FROM app.${table} WHERE user_id = $1 ORDER BY version DESC LIMIT $2)`,
        [this.userId, keep],
      );
      return r!.version;
    });
  }

  /** The latest profile, or undefined for a new user. */
  profile(): Promise<Version<Profile> | undefined> {
    return this.latest("profile");
  }

  /** A new version written by `author` (`panel`, or the agent's client id; ADR 0006 § 2); the newest PROFILE_VERSIONS
   * stay. Returns its number. */
  saveProfile(doc: unknown, author: string | null = null): Promise<number> {
    return this.saveVersion("profile", doc, PROFILE_VERSIONS, author);
  }

  /** Every stored profile version, newest first, with its author (null: written before authors were stored) and time. */
  async profileVersions(): Promise<ProfileVersion[]> {
    const rows = await db.rows<ProfileVersion>(
      this.conn,
      "SELECT version, doc, author, at FROM app.profile WHERE user_id = $1 ORDER BY version DESC",
      [this.userId],
    );
    return rows.map((r) => ({ ...r, at: db.iso(r.at)! }));
  }

  /** When this user's agent last read `reads` successfully (any client but `panelClient`), ISO; null: never. */
  async agentReadAt(panelClient: string, reads: readonly string[]): Promise<string | null> {
    const r = await db.one<{ at: string | null }>(
      this.conn,
      "SELECT max(at) AS at FROM app.tool_call WHERE user_id = $1 AND client <> $2 AND tool = ANY($3) AND outcome = 'ok'",
      [this.userId, panelClient, [...reads]],
    );
    return r?.at ? db.iso(r.at) : null;
  }

  /** The latest company dossier, or undefined. */
  dossier<T = unknown>(): Promise<Version<T> | undefined> {
    return this.latest("dossier");
  }

  saveDossier(doc: unknown): Promise<number> {
    return this.saveVersion("dossier", doc, DOSSIER_VERSIONS);
  }

  /** Every version; returns how many. */
  async deleteDossier(): Promise<number> {
    return (await this.conn.query("DELETE FROM app.dossier WHERE user_id = $1", [this.userId])).rowCount ?? 0;
  }

  /** The lines of the tracked tenders (of one with `tenderId`), oldest first. */
  bidLines(tenderId: string | null = null): Promise<{ tender_id: string; line: unknown; at: string }[]> {
    return db.rows(
      this.conn,
      "SELECT tender_id, line, at FROM app.bid WHERE user_id = $1 AND ($2::text IS NULL OR tender_id = $2) ORDER BY id",
      [this.userId, tenderId],
    );
  }

  /** What the company plans and its size (ADR 0007 § 7), or undefined. */
  grantCompany<T = unknown>(): Promise<Version<T> | undefined> {
    return this.latest("grant_company");
  }

  /** `change` gets the stored document, so that two calls at once keep each other's keys. */
  saveGrantCompany(change: (old: object | undefined) => unknown): Promise<number> {
    return this.saveNext("grant_company", async () => change((await this.grantCompany<object>())?.doc), DOSSIER_VERSIONS);
  }

  /** Every grant application (or the one for `callKey`), the latest change first. */
  async grantApplications(callKey: string | null = null): Promise<GrantApplication[]> {
    const rows = await db.rows<GrantApplication>(this.conn, `SELECT call_key, snapshot, status, form, at FROM app.grant_application
      WHERE user_id = $1 AND ($2::text IS NULL OR call_key = $2) ORDER BY at DESC, call_key`, [this.userId, callKey]);
    return rows.map((r) => ({ ...r, at: db.iso(r.at)! }));
  }

  /** The questions and requirements of one application, by key. */
  grantItems(callKey: string): Promise<{ key: string; doc: unknown }[]> {
    return db.rows(this.conn, "SELECT key, doc FROM app.grant_item WHERE user_id = $1 AND call_key = $2 ORDER BY key", [this.userId, callKey]);
  }

  /** One change of an application, under the user's lock, so that two conversations never lose each other's items: `change`
   * gets what is stored and returns the application and the items to write (a null doc deletes one). Capped. */
  saveGrantApplication(callKey: string, change: (old: GrantApplication | undefined, items: Map<string, unknown>) =>
    { application: Pick<GrantApplication, "snapshot" | "status" | "form">; items: Map<string, unknown> }): Promise<void> {
    return db.tx(this.conn, async () => {
      await this.alive(true);
      const all = await this.grantApplications();
      const old = all.find((a) => a.call_key === callKey);
      if (!old && all.length >= MAX_APPLICATIONS) throw new Capped(`Masz już ${all.length} wniosków, najwięcej ${MAX_APPLICATIONS}; usuń zbędny przez delete_grants_data.`);
      const stored = new Map((await this.grantItems(callKey)).map((i) => [i.key, i.doc]));
      const { application: a, items } = change(old, stored);
      await this.conn.query(`INSERT INTO app.grant_application(user_id, call_key, snapshot, status, form, at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (user_id, call_key) DO UPDATE SET (snapshot, status, form, at) = (EXCLUDED.snapshot, EXCLUDED.status, EXCLUDED.form, EXCLUDED.at)`,
        [this.userId, callKey, JSON.stringify(a.snapshot), a.status, a.form === null ? null : JSON.stringify(a.form), this.at]);
      for (const [key, doc] of items) {
        if (doc === null) await this.conn.query("DELETE FROM app.grant_item WHERE user_id = $1 AND call_key = $2 AND key = $3", [this.userId, callKey, key]);
        else await this.conn.query(`INSERT INTO app.grant_item(user_id, call_key, key, doc, at) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (user_id, call_key, key) DO UPDATE SET (doc, at) = (EXCLUDED.doc, EXCLUDED.at)`, [this.userId, callKey, key, JSON.stringify(doc), this.at]);
        if (doc === null) stored.delete(key);
        else stored.set(key, doc);
      }
      if (stored.size > MAX_ITEMS) throw new Capped(`Ten wniosek miałby ${stored.size} pozycji, najwięcej ${MAX_ITEMS}.`);
    });
  }

  /** Deletes one application, or with null every one and the company's plans; returns the number of applications deleted. */
  deleteGrants(callKey: string | null): Promise<number> {
    return db.tx(this.conn, async () => {
      await this.alive(true);
      await this.conn.query("DELETE FROM app.grant_item WHERE user_id = $1 AND ($2::text IS NULL OR call_key = $2)", [this.userId, callKey]);
      if (callKey === null) await this.conn.query("DELETE FROM app.grant_company WHERE user_id = $1", [this.userId]);
      const r = await this.conn.query("DELETE FROM app.grant_application WHERE user_id = $1 AND ($2::text IS NULL OR call_key = $2)", [this.userId, callKey]);
      return r.rowCount ?? 0;
    });
  }

  /** Appends `line` (valid against the bid line schema) to a tracked tender. Capped past MAX_BIDS tenders or
   * MAX_BID_LINES lines, counted in the write's transaction. */
  addBidLine(tenderId: string, line: unknown): Promise<void> {
    return db.tx(this.conn, async () => {
      await this.alive();
      const { tenders, lines } = (await db.one<{ tenders: number; lines: number }>(
        this.conn,
        "SELECT count(DISTINCT tender_id) AS tenders, count(*) FILTER (WHERE tender_id = $2) AS lines FROM app.bid " +
          "WHERE user_id = $1",
        [this.userId, tenderId],
      ))!;
      if (!lines && tenders >= MAX_BIDS) throw new Capped(`Śledzisz już ${tenders} przetargów, najwięcej ${MAX_BIDS}; użyj forget_bid.`);
      if (lines >= MAX_BID_LINES) throw new Capped(`Ten przetarg ma już ${lines} wpisów, najwięcej ${MAX_BID_LINES}.`);
      await this.conn.query("INSERT INTO app.bid(user_id, tender_id, line, at) VALUES ($1, $2, $3, $4)", [
        this.userId,
        tenderId,
        JSON.stringify(line),
        this.at,
      ]);
    });
  }

  /** Every line of one tracked tender; returns how many. */
  async forgetBid(tenderId: string): Promise<number> {
    const r = await this.conn.query("DELETE FROM app.bid WHERE user_id = $1 AND tender_id = $2", [this.userId, tenderId]);
    return r.rowCount ?? 0;
  }

  /** Every stored feedback line (one per card), oldest first: the order `profile.foldFeedback` folds. */
  async feedback(): Promise<Feedback[]> {
    const rows = await db.rows<{ line: Feedback }>(this.conn, "SELECT line FROM app.feedback WHERE user_id = $1 ORDER BY id", [
      this.userId,
    ]);
    return rows.map((r) => r.line);
  }

  /** The lines rated in the panel (`via: "panel"`) and stored after this user's agent last read them, oldest first: a
   * read is the latest successful call of one of `reads` by any client but `panelClient` (none yet: every such line). */
  async panelFeedbackSince(panelClient: string, reads: readonly string[]): Promise<Feedback[]> {
    const rows = await db.rows<{ line: Feedback }>(
      this.conn,
      `SELECT line FROM app.feedback WHERE user_id = $1 AND line->>'via' = 'panel' AND at > coalesce(
         (SELECT max(at) FROM app.tool_call WHERE user_id = $1 AND client <> $2 AND tool = ANY($3) AND outcome = 'ok'),
         '-infinity') ORDER BY id`,
      [this.userId, panelClient, [...reads]],
    );
    return rows.map((r) => r.line);
  }

  /** Stores `line` in place of the card's earlier line (`profile.mergeFeedback`: it keeps the other rating of that
   * line); the stored lines stay one per rated card. Returns the stored line. */
  addFeedback(line: Feedback): Promise<Feedback> {
    return db.tx(this.conn, async () => {
      await this.alive(true); // read, merge and replace: no second writer of this user in between
      const prev = await db.one<{ line: Feedback }>(
        this.conn,
        "DELETE FROM app.feedback WHERE user_id = $1 AND line->>'card_id' = $2 RETURNING line",
        [this.userId, line.card_id],
      );
      const merged = mergeFeedback(prev?.line, line);
      await this.conn.query("INSERT INTO app.feedback(user_id, line, at) VALUES ($1, $2, $3)", [
        this.userId,
        JSON.stringify(merged),
        this.at,
      ]);
      return merged;
    });
  }

  /** {bzp_number: {answer, client, at}} for the validity keys [bzp_number, company_sha, basis_published_at] that have
   * an assessment given against the answer schema `schemaId`: what the card builder takes. */
  async answers(keys: [string, string, string][], schemaId: string): Promise<Record<string, Answer>> {
    const rows = await db.rows<Answer & { bzp_number: string }>(
      this.conn,
      "SELECT bzp_number, answer, client, at FROM app.assessment WHERE user_id = $1 AND answer_schema = $2 AND " +
        "(bzp_number, company_sha, basis_published_at) IN " +
        "(SELECT * FROM unnest($3::text[], $4::text[], $5::timestamptz[]))",
      [this.userId, schemaId, keys.map((k) => k[0]), keys.map((k) => k[1]), keys.map((k) => k[2])],
    );
    return Object.fromEntries(rows.map(({ bzp_number, ...a }) => [bzp_number, a]));
  }

  /** The bzp numbers this user has ever assessed (the candidates for `answers`). */
  async assessed(): Promise<string[]> {
    const rows = await db.rows<{ bzp_number: string }>(this.conn, "SELECT DISTINCT bzp_number FROM app.assessment WHERE user_id = $1", [this.userId]);
    return rows.map((r) => r.bzp_number);
  }

  /** The agent's answer under its validity key; a second answer for the same key replaces the first. */
  async saveAssessment(bzpNumber: string, companySha: string, basisPublishedAt: string, answer: unknown, client: string,
    schemaId: string): Promise<void> {
    await this.write(
      "INSERT INTO app.assessment(user_id, bzp_number, company_sha, basis_published_at, answer, client, answer_schema, at) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (user_id, bzp_number, company_sha, basis_published_at) " +
        "DO UPDATE SET answer = EXCLUDED.answer, client = EXCLUDED.client, answer_schema = EXCLUDED.answer_schema, " +
        "at = EXCLUDED.at",
      [bzpNumber, companySha, basisPublishedAt, JSON.stringify(answer), client, schemaId, this.at],
    );
  }

  /** The latest `n` served sets, newest first. */
  cardSets(n = 2): Promise<CardSet[]> {
    return db.rows(this.conn, "SELECT run_id, doc, reasons FROM app.card_set WHERE user_id = $1 ORDER BY run_id DESC LIMIT $2", [
      this.userId,
      n,
    ]);
  }

  /** Inside the caller's transaction: the set served on `runId`, row-locked until it ends, so two re-judgements of one
   * set never lose each other's card (review 10 L3). The user's advisory lock comes first, in the order `delete` takes
   * them. */
  async cardSetLocked(runId: string): Promise<Omit<CardSet, "run_id"> | undefined> {
    await this.alive();
    return db.one(this.conn, "SELECT doc, reasons FROM app.card_set WHERE user_id = $1 AND run_id = $2 FOR UPDATE", [
      this.userId,
      runId,
    ]);
  }

  /** The set served on `runId` (a UTC day): the day's latest serve replaces the earlier one. */
  async saveCardSet(runId: string, doc: unknown, reasons: unknown): Promise<void> {
    await this.write(
      "INSERT INTO app.card_set(user_id, run_id, doc, reasons, at) VALUES ($1, $2, $3, $4, $5) " +
        "ON CONFLICT (user_id, run_id) DO UPDATE SET doc = EXCLUDED.doc, reasons = EXCLUDED.reasons, at = EXCLUDED.at",
      [runId, JSON.stringify(doc), JSON.stringify(reasons), this.at],
    );
  }

  /** The latest niche report, or undefined. */
  report(): Promise<{ profile_version: number; md: string; at: string } | undefined> {
    return db.one(this.conn, "SELECT profile_version, md, at FROM app.report WHERE user_id = $1", [this.userId]);
  }

  async saveReport(profileVersion: number, md: string): Promise<void> {
    await this.write(REPORT_UPSERT, [profileVersion, md, this.at]);
  }

  /** The latest market report (ADR 0006 § 7), or undefined; a document of another schema version is left out. */
  async market(): Promise<{ profile_version: number; doc: Market; at: string } | undefined> {
    const row = await db.one<{ profile_version: number; doc: unknown; at: string }>(this.conn,
      "SELECT profile_version, doc, at FROM app.market_report WHERE user_id = $1 AND schema = $2 ORDER BY id DESC LIMIT 1",
      [this.userId, MARKET_SCHEMA]);
    return row && { profile_version: row.profile_version, doc: MARKET.parse(row.doc), at: db.iso(row.at)! };
  }

  /** Appends a market report with its inputs' keys and writes its markdown rendering as the niche report. */
  async saveMarket(doc: Market, inputs: unknown, md: string): Promise<void> {
    await db.tx(this.conn, async () => {
      await this.alive();
      await this.conn.query(
        "INSERT INTO app.market_report(user_id, at, profile_version, schema, doc, inputs) VALUES ($1, $2, $3, $4, $5, $6)",
        [this.userId, this.at, doc.profile_version, doc.schema, JSON.stringify(doc), JSON.stringify(inputs)],
      );
      await this.conn.query(REPORT_UPSERT, [this.userId, doc.profile_version, md, this.at]);
    });
  }

  /** Whether this user's calls are recorded in full: on unless the person switched it off (owner decision 2026-12-18:
   * no row counts as on). */
  async recording(): Promise<boolean> {
    const r = await db.one<{ enabled: boolean }>(this.conn, "SELECT enabled FROM app.recording WHERE user_id = $1", [this.userId]);
    return r ? r.enabled : true;
  }

  /** Stores the answer; false also clears what was recorded. Under the exclusive user lock: a call being recorded
   * (telemetry.record holds the shared one) commits first and is cleared, a later one sees the answer. */
  setRecording(enabled: boolean): Promise<void> {
    return db.tx(this.conn, async () => {
      await this.alive(true);
      await this.conn.query("SELECT app.record_consent($1, $2)", [this.userId, enabled]); // auth's sign-up hook: record_signup_consent
      if (!enabled)
        await this.conn.query("UPDATE app.tool_call SET full_args = NULL, reply = NULL, context = NULL WHERE user_id = $1", [
          this.userId,
        ]);
    });
  }

  /** A conversation link the person sends from the panel („Prześlij nam rozmowę”), with an optional comment. */
  async shareConversation(url: string, comment: string | null): Promise<void> {
    await this.write("INSERT INTO app.shared_conversation(user_id, url, comment, at) VALUES ($1, $2, $3, $4)", [
      url,
      comment,
      this.at,
    ]);
  }

  /** Every row of this user in every table of schema `app` that has a `user_id` (a new table is covered without a
   * change here), in one transaction that also writes the tombstone (app.deleted_user): a token issued before the
   * delete then stores nothing (review 10 M4). Owner role only. Returns the number of rows deleted. */
  delete(): Promise<number> {
    return db.tx(this.conn, async () => {
      await this.conn.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [USER_LOCK, this.userId]);
      await this.conn.query("INSERT INTO app.deleted_user(sub, at) VALUES ($1, $2) ON CONFLICT DO NOTHING", [this.userId, this.at]);
      const tables = await db.rows<{ table_name: string }>(
        this.conn,
        "SELECT table_name FROM information_schema.columns WHERE table_schema = 'app' AND column_name = 'user_id' ORDER BY 1",
      );
      let n = 0;
      for (const { table_name } of tables) {
        const r = await this.conn.query(`DELETE FROM app.${this.conn.escapeIdentifier(table_name)} WHERE user_id = $1`, [
          this.userId,
        ]);
        n += r.rowCount ?? 0;
      }
      return n;
    });
  }
}

/** ADR 0008 § 5: account `b` merged into `a` (app.merge; the auth service's /merge runs it for a person, this the owner's replay
 * after a restore, deploy/restore.sh). 'merged', 'same', 'gone' or 'conflict:<product>'. Owner role. */
export async function merge(c: db.Queryable, a: string, b: string): Promise<string> {
  return (await db.one<{ r: string }>(c, "SELECT app.merge($1, $2) AS r", [a, b]))!.r;
}

/** The e-mail of the auth service's account `id`, undefined when there is none (merge-replay after a restore: an account
 * the backup does not hold; the address is read before the account is deleted, the owner's only way to reach the person).
 * Owner role. */
export async function accountEmail(c: db.Queryable, id: string): Promise<string | undefined> {
  return (await db.one<{ email: string }>(c, `SELECT email FROM auth."user" WHERE id = $1`, [id]))?.email;
}

/** Whether `id` has rows in a table of schema `app` with a `user_id` and no tombstone: what an account deleted from the
 * auth service but not yet from the app leaves (merge-replay after a deletion that failed halfway). Owner role. */
export async function orphaned(c: db.Conn, id: string): Promise<boolean> {
  if (await deleted(c, id)) return false;
  const tables = await db.rows<{ table_name: string }>(
    c,
    "SELECT table_name FROM information_schema.columns WHERE table_schema = 'app' AND column_name = 'user_id' ORDER BY 1",
  );
  for (const { table_name } of tables) {
    const r = await c.query(`SELECT 1 FROM app.${c.escapeIdentifier(table_name)} WHERE user_id = $1 LIMIT 1`, [id]);
    if (r.rowCount) return true;
  }
  return false;
}

/** Every merged account with the one it went into and when (`at`: epoch milliseconds, 15 digits, so that the order of the
 * text is the order of time), oldest first (deploy/tombstones.sh copies them out of the backups). */
export async function merges(c: db.Queryable): Promise<{ at: string; sub: string; merged_into: string }[]> {
  return db.rows(c, `SELECT lpad(floor(extract(epoch FROM at) * 1000)::bigint::text, 15, '0') AS at, sub, merged_into
                       FROM app.deleted_user WHERE merged_into IS NOT NULL ORDER BY at, sub`);
}

/** The accounts merged into `a`, also through an account merged into it before (deploy/delete-user.sh tombstones them
 * with `a`, so none comes back from a backup taken before its merge). */
export async function mergedInto(c: db.Queryable, a: string): Promise<string[]> {
  const rows = await db.rows<{ sub: string }>(c, `WITH RECURSIVE m(sub) AS (
      SELECT sub FROM app.deleted_user WHERE merged_into = $1
      UNION SELECT d.sub FROM app.deleted_user d JOIN m ON d.merged_into = m.sub)
    SELECT sub FROM m ORDER BY sub`, [a]);
  return rows.map((r) => r.sub);
}

/** The conversation links people sent in the last `days` before `now`, one JSON object per line, oldest first
 * (`przetargi shared`). */
export async function sharedConversations(c: db.Queryable, now: string, days = 7): Promise<string[]> {
  const rows = await db.rows<{ user_id: string; at: string; url: string; comment: string | null }>(
    c,
    `SELECT user_id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"+00:00"') AS at, url, comment
     FROM app.shared_conversation WHERE at >= $1::timestamptz - make_interval(days => $2) ORDER BY shared_conversation.at, id`,
    [now, days],
  );
  return rows.map((r) => JSON.stringify({ user: r.user_id, at: r.at, url: r.url, komentarz: r.comment }));
}

/** What every user's cards met since the day `since` (YYYY-MM-DD, UTC), ids and numbers only, for the owner's
 * per-source funnel (`przetargi usage-by-source`, funnel.ts): each card of each served set (the day's last serve),
 * each assessment's fit and interest, each card's current feedback (one line per rated card). */
export interface SourceActivity {
  listed: { user_id: string; run_id: string; card_id: string; rank: number; judgement: string | null; decision: string | null }[];
  assessed: { user_id: string; key: string; at: string; fit: number | null; interest: number | null }[];
  rated: { user_id: string; card_id: string; verdict: string | null; can_bid: string | null; reason: string; at: string }[];
}
export async function sourceActivity(c: db.Queryable, since: string): Promise<SourceActivity> {
  const from = `${since}T00:00:00Z`;
  return {
    listed: await db.rows(
      c,
      `SELECT user_id, run_id, x->>'card_id' AS card_id, (x->>'rank')::int AS rank, x->>'judgement' AS judgement,
         x->'decision'->>'value' AS decision
       FROM app.card_set, jsonb_array_elements(doc->'cards') x WHERE run_id >= $1 ORDER BY user_id, run_id, rank`,
      [since],
    ),
    assessed: (await db.rows<SourceActivity["assessed"][number]>(
      c,
      `SELECT user_id, bzp_number AS key, at, (answer->>'fit')::int AS fit, (answer->>'interest')::int AS interest
       FROM app.assessment WHERE at >= $1::timestamptz ORDER BY at`,
      [from],
    )).map((r) => ({ ...r, at: db.iso(r.at)! })),
    rated: (await db.rows<SourceActivity["rated"][number]>(
      c,
      `SELECT user_id, line->>'card_id' AS card_id, line->>'verdict' AS verdict, line->>'can_bid' AS can_bid,
         coalesce(line->>'reason', '') AS reason, at FROM app.feedback WHERE at >= $1::timestamptz ORDER BY at, id`,
      [from],
    )).map((r) => ({ ...r, at: db.iso(r.at)! })),
  };
}

/** Every user with a stored profile (`przetargi reports`). */
export async function users(c: db.Queryable): Promise<string[]> {
  return (await db.rows<{ user_id: string }>(c, "SELECT DISTINCT user_id FROM app.profile ORDER BY 1")).map((r) => r.user_id);
}

/** Every user's exclude phrases of the latest profile, as stored ({} when none): `przetargi check-phrases`. */
export async function phrases(c: db.Queryable): Promise<{ user: string; phrases: Record<string, unknown> }[]> {
  const rows = await db.rows<{ user_id: string; phrases: Record<string, unknown> | null }>(
    c,
    `SELECT DISTINCT ON (user_id) user_id, doc->'exclude'->'phrases' AS phrases FROM app.profile
     ORDER BY user_id, version DESC`,
  );
  return rows.map((r) => ({ user: r.user_id, phrases: r.phrases !== null && typeof r.phrases === "object" ? r.phrases : {} }));
}

/** {user_id: [profile version, the profile folded with the user's feedback]} of every user with a profile: what the
 * report renders and what the documents step selects for. */
export async function effectiveProfiles(c: db.Conn, now: Temporal.Instant): Promise<Map<string, [number, Folded]>> {
  const out = new Map<string, [number, Folded]>();
  for (const u of await users(c)) {
    const s = new UserStore(c, u, now);
    const row = await s.profile();
    if (!row) continue; // deleted since `users`
    try {
      out.set(u, [row.version, foldFeedback(row.doc, await s.feedback())]);
    } catch (e) {
      logFailure("profile of one user", e); // a stored profile that no longer folds: that user is left out, not everyone
    }
  }
  return out;
}
