import { createHmac, timingSafeEqual } from "node:crypto";
import { parseCookies } from "better-auth/cookies";
import { config } from "./config.mjs";
import { auth, pool } from "./auth.mjs";
import { page } from "./pages.mjs";

// The merge of two accounts (ADR 0008 § 5). Signed in as A (this site's session cookie, never touched here), the person
// signs in as B on /merge, with B's password or Google; B's session is not given to the browser as its session: its
// token waits in MERGE_COOKIE, sealed with the auth secret and bound to A's session. The page then names both accounts,
// and „Scal konta” merges B into A (app.merge, one transaction) only when, in that one request: the Origin is this
// site's, A's session is live, the sealed cookie is bound to it, B's session is live and was created in the last
// FRESH_MS by that sign-in, and both account ids equal the ones the page named. Abandoned at any step, the browser is
// still A's: B's short session ends with „Anuluj”, or by itself within FRESH_MS.

export const MERGE_PATH = "/merge";
export const FRESH_MS = 10 * 60 * 1000;
// __Host-: on https a sibling subdomain cannot set it (no Domain, Path=/, Secure); the seal makes one it planted useless
// anyway. Path=/ because Google's callback (/api/auth/callback/google) must see it too
export const MERGE_COOKIE = config.SECURE_COOKIES ? "__Host-przetargi_merge" : "przetargi_merge";
const mergeCookie = (value) => `${MERGE_COOKIE}=${value}; Path=/; Max-Age=${value ? FRESH_MS / 1000 : 0}; HttpOnly; SameSite=Lax` +
  (config.SECURE_COOKIES ? "; Secure" : "");

const mac = (body) => createHmac("sha256", config.BETTER_AUTH_SECRET).update(`merge:${body}`).digest("base64url");
/** `state` ({a: A's session id, b: B's session token or null, at: ms}) as the cookie's value: its JSON and a MAC of it. */
export const seal = (state) => {
  const body = Buffer.from(JSON.stringify(state)).toString("base64url");
  return `${body}.${mac(body)}`;
};
/** The state of a sealed value, or null when it is not one of ours, or older than FRESH_MS at `now`. */
export function unseal(value, now = Date.now()) {
  const [body, sig] = String(value ?? "").split(".");
  if (!body || !sig) return null;
  const want = Buffer.from(mac(body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const state = JSON.parse(Buffer.from(body, "base64url").toString());
    return typeof state?.a === "string" && typeof state.at === "number" && now - state.at <= FRESH_MS && now >= state.at ? state : null;
  } catch {
    return null;
  }
}
const stateOf = (request) => unseal(parseCookies(request.headers.get("cookie") ?? "").get(MERGE_COOKIE));

// Better Auth's session cookies (also with the __Secure- prefix on https): a sign-in for the merge never sets them
const SESSION_COOKIE = /^(?:__Secure-)?better-auth\.(session_token|session_data|dont_remember)=([^;]*)/;
/** B's new session token from a sign-in's Set-Cookie headers (the signed cookie is `<token>.<signature>`), and the
 * headers without Better Auth's session cookies. */
export function takeSession(setCookies) {
  let token = null;
  const rest = [];
  for (const c of setCookies) {
    const m = SESSION_COOKIE.exec(c);
    if (!m) rest.push(c);
    else if (m[1] === "session_token" && m[2]) token = decodeURIComponent(m[2]).split(".")[0];
  }
  return { token, rest };
}

const ctx = () => auth.$context;
/** A live session by its token: {session, user}, or null when there is none or it has expired. */
async function live(token) {
  if (!token) return null;
  const found = await (await ctx()).internalAdapter.findSession(token);
  return found && new Date(found.session.expiresAt).getTime() > Date.now() ? found : null;
}
/** B's session ends with the merge flow: at most FRESH_MS after its sign-in, whatever Better Auth gave it. */
async function shorten(token) {
  const found = await live(token);
  if (!found) return null;
  const end = new Date(new Date(found.session.createdAt).getTime() + FRESH_MS);
  await (await ctx()).internalAdapter.updateSession(token, { expiresAt: end });
  return found;
}
const end = async (token) => token && (await ctx()).internalAdapter.deleteSession(token);

const redirect = (location, cookies = []) => {
  const headers = new Headers({ location });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 303, headers });
};
const FORWARDED = ["user-agent", "x-real-ip", "origin", "referer"]; // never the cookie: the sign-in must not see A's session

/** How an account signs in, as the page says it. */
async function signIns(userId) {
  const kinds = (await (await ctx()).internalAdapter.findAccounts(userId)).map((a) => a.providerId);
  return [kinds.includes("credential") && "hasłem", kinds.includes("google") && "przez Google"].filter(Boolean).join(" albo ") || "—";
}
/** What the confirmation page names: both accounts, what moves, the conflict if any (app.merge_preview, app.merge's rules). */
async function preview(a, b) {
  const { rows } = await pool.query("SELECT app.merge_preview($1, $2) AS p", [a.id, b.id]);
  const p = rows[0].p;
  const conflict = ["tenders", "grants"].find((x) => p[x][0] && p[x][1]) ?? null;
  return { a: { id: a.id, email: a.email, signIns: await signIns(a.id) }, b: { id: b.id, email: b.email, signIns: await signIns(b.id) },
    moves: ["tenders", "grants"].filter((x) => p[x][1]), recordingOff: p.recording_off, conflict };
}

/** GET and POST /merge. */
export async function merge(request, url) {
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const state = stateOf(request);
  if (request.method === "POST") {
    // SameSite=Lax lets a sibling subdomain post here with the cookies; its Origin is not ours
    if (request.headers.get("origin") !== new URL(config.BASE_URL).origin) return new Response("Forbidden", { status: 403 });
    if (!session) return redirect("/sign-in");
    return post(request, session, state);
  }
  if (!session) return redirect("/sign-in");
  const mine = state && state.a === session.session.id ? state : null;
  const b = await live(mine?.b);
  const error = url.searchParams.get("error");
  if (!b) {
    // a Google sign-in that came back without an account, or a flow that outlived FRESH_MS
    const why = error === "expired" ? "logowanie na drugie konto trwało za długo albo zostało przerwane; zaloguj się na nie jeszcze raz"
      : error ? "nie udało się zalogować przez Google na drugie konto; spróbuj jeszcze raz albo zaloguj się hasłem" : undefined;
    return page(MERGE_PATH, { account: { id: session.user.id, email: session.user.email }, error: why, status: why ? 400 : 200 });
  }
  if (b.user.id === session.user.id) { // Google signed in the account that is already here
    await end(mine.b);
    return page(MERGE_PATH, { account: session.user, error: SAME, status: 400, cookies: [mergeCookie("")] });
  }
  return confirmation(session.user, b.user);
}

const SAME = "to jest konto, na którym już jesteś zalogowany; zaloguj się na to drugie";

async function confirmation(a, b, o = {}) {
  const merging = await preview(a, b);
  if (merging.conflict) return page(`${MERGE_PATH}/refused`, { merging, status: 409 });
  return page(`${MERGE_PATH}/confirm`, { merging, ...o });
}

async function post(request, session, state) {
  const form = Object.fromEntries(await request.formData().catch(() => new FormData()));
  // Enter in a field presses the form's first submit button, the unnamed one before Google's (pages.mjs, google)
  if (!form.step && !form.via && form.email) form.step = "sign-in";
  const mine = state && state.a === session.session.id ? state : null;
  if (form.step === "cancel") {
    await end(mine?.b);
    return redirect("/panel", [mergeCookie("")]);
  }
  if (form.via === "google") {
    if (!config.GOOGLE) return page(MERGE_PATH, { account: session.user, error: "logowanie przez Google jest wyłączone", status: 400 });
    const res = await auth.handler(new Request(new URL("/api/auth/sign-in/social", config.BASE_URL), {
      method: "POST",
      headers: headersOf(request),
      body: JSON.stringify({ provider: "google", callbackURL: MERGE_PATH, errorCallbackURL: MERGE_PATH }),
    }));
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.url) return page(MERGE_PATH, { account: session.user, error: "nie udało się otworzyć logowania Google; spróbuj jeszcze raz", status: 400 });
    // the browser keeps A's session: what Better Auth sets here is Google's state, not a session
    return redirect(out.url, [...takeSession(res.headers.getSetCookie()).rest, mergeCookie(seal({ a: session.session.id, b: null, at: Date.now() }))]);
  }
  if (form.step === "sign-in") {
    const res = await auth.handler(new Request(new URL("/api/auth/sign-in/email", config.BASE_URL), {
      method: "POST",
      headers: headersOf(request),
      body: JSON.stringify({ email: form.email, password: form.password }),
    }));
    const { token } = takeSession(res.headers.getSetCookie());
    if (!res.ok || !token) {
      const error = res.status === 429 ? "za dużo prób; odczekaj minutę i spróbuj ponownie" : "nieprawidłowy e-mail lub hasło";
      return page(MERGE_PATH, { account: session.user, values: { email: form.email }, error, status: res.status === 429 ? 429 : 400 });
    }
    const b = await shorten(token);
    if (!b || b.user.id === session.user.id) {
      await end(token);
      return page(MERGE_PATH, { account: session.user, error: SAME, status: 400 });
    }
    return redirect(MERGE_PATH, [mergeCookie(seal({ a: session.session.id, b: token, at: Date.now() }))]);
  }
  if (form.step !== "confirm") return new Response("Bad request", { status: 400 });
  // S4: both live sessions in this one request, B's fresh and from this flow, and the accounts the page named
  const b = await live(mine?.b);
  const fresh = b && Date.now() - new Date(b.session.createdAt).getTime() <= FRESH_MS;
  if (!b || !fresh) {
    await end(mine?.b);
    return redirect(`${MERGE_PATH}?error=expired`, [mergeCookie("")]);
  }
  if (form.a !== session.user.id || form.b !== b.user.id) {
    // another account signed in here since the page was shown (another tab): this page names the accounts as they are now
    return confirmation(session.user, b.user, { error: "w tej przeglądarce są teraz zalogowane inne konta niż na stronie, którą potwierdziłeś. Sprawdź je i potwierdź jeszcze raz", status: 409 });
  }
  const { rows } = await pool.query("SELECT app.merge($1, $2) AS r", [session.user.id, b.user.id]);
  const r = rows[0].r;
  if (r.startsWith("conflict:")) return confirmation(session.user, b.user);
  if (r !== "merged") {
    await end(mine.b);
    return page(MERGE_PATH, { account: session.user, error: "drugie konto zostało właśnie usunięte albo scalone; nic nie zmieniono na Twoim koncie", status: 409 });
  }
  return page(`${MERGE_PATH}/done`, { merging: { a: { email: session.user.email }, b: { email: b.user.email } }, cookies: [mergeCookie("")] });
}

function headersOf(request) {
  const headers = new Headers({ "content-type": "application/json", accept: "application/json" });
  for (const h of FORWARDED) if (request.headers.has(h)) headers.set(h, request.headers.get(h));
  return headers;
}

/** Google's callback (/api/auth/callback/google). When it ends a merge's sign-in (Better Auth sends it on to /merge), the
 * new session is B's: it goes into MERGE_COOKIE, and the browser's session stays A's. A callback of a flow that is not
 * this browser's merge, or that outlived FRESH_MS, gives no session at all (the page says to start again). Any other
 * callback is Better Auth's as it was. */
export async function googleCallback(request) {
  const before = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const state = stateOf(request);
  const res = await auth.handler(request);
  const to = res.headers.get("location");
  if (!to || new URL(to, config.BASE_URL).pathname !== MERGE_PATH) return res;
  const { token, rest } = takeSession(res.headers.getSetCookie());
  const headers = new Headers({ location: to });
  for (const c of rest) headers.append("set-cookie", c);
  if (!token) return new Response(null, { status: 303, headers }); // Google's error: /merge?error=…, nothing signed in
  const ours = before && state && state.a === before.session.id && state.b === null;
  if (!ours) {
    await end(token);
    headers.set("location", `${MERGE_PATH}?error=expired`);
    headers.append("set-cookie", mergeCookie(""));
    return new Response(null, { status: 303, headers });
  }
  await shorten(token);
  headers.set("location", MERGE_PATH);
  headers.append("set-cookie", mergeCookie(seal({ a: before.session.id, b: token, at: Date.now() })));
  return new Response(null, { status: 303, headers });
}
