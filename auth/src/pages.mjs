import escape from "lodash/escape.js";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { config } from "./config.mjs";

// The pages of the auth service as plain server-rendered HTML: the three Better Auth's authorize endpoint redirects to
// (sign-in, sign-up, consent) and the password reset (ADR 0004 § 3.1). `q` is the signed authorization request the
// page was opened with; it goes back unchanged in a hidden field.

const field = (name, label, type, autocomplete = type === "password" ? "current-password" : "on") =>
  `<label>${label}<input name="${name}" type="${type}" required autocomplete="${autocomplete}"></label>`;
// a second submit button of the same form: Google needs no e-mail or password, so the browser does not ask for them
const googleButton = (label) =>
  config.GOOGLE ? `<button class="alt" name="via" value="google" formnovalidate>${label}</button>` : "";
const withQuery = (path, q) => `${path}${q ? `?${escape(q)}` : ""}`;

// ADR 0004 req 10: the system UI font stack (no web fonts), light and dark
const STYLE = `
:root{--paper:#F4EFE4;--sheet:#FFFDF8;--ink:#1B1A17;--muted:#5C564C;--muted2:#4A453D;--rule:#CFC6B4;--stamp:#B3261E;
--link:#9E2A1F;--link-hover:#6E1A12;--sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Noto Sans",sans-serif}
@media (prefers-color-scheme: dark){:root{--paper:#1C1A16;--sheet:#26231D;--ink:#EDE6D6;--muted:#B5AC9A;--muted2:#D2C9B6;
--rule:#4A453D;--stamp:#F2877B;--link:#F4A493;--link-hover:#FFC9BC;color-scheme:dark}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 var(--sans);padding:22px 20px 60px}
a{color:var(--link);text-underline-offset:3px}a:hover{color:var(--link-hover)}
a:focus-visible,input:focus-visible,button:focus-visible{outline:2px solid var(--stamp);outline-offset:2px}
.mast,main{max-width:28rem;margin:0 auto}
.mast{display:flex;justify-content:space-between;align-items:baseline;gap:12px;border-bottom:1px solid var(--rule);padding-bottom:10px}
.brand{font-weight:700;font-size:24px;letter-spacing:-.02em;color:var(--ink);text-decoration:none}
.brand span{color:var(--stamp)}.brand:hover{color:var(--ink)}
.mast a:not(.brand){font-size:14px;color:var(--muted)}
main{margin-top:28px}
h1{font-weight:650;font-size:26px;line-height:1.2;letter-spacing:-.01em;margin:0 0 16px}
form{background:var(--sheet);border:1px solid var(--rule);border-radius:10px;padding:20px 22px 22px;margin:18px 0 22px}
label{display:block;margin:0 0 14px;font-size:14px;font-weight:600;color:var(--muted2)}
input{display:block;width:100%;margin-top:5px;padding:.6rem .7rem;font:16px var(--sans);color:var(--ink);background:var(--paper);
border:1px solid var(--rule);border-radius:6px}
label.check{display:flex;gap:10px;align-items:flex-start;font-weight:400;color:var(--ink)}
label.check input{width:auto;margin:4px 0 0;flex:none}
button{min-height:44px;padding:.55rem 1.3rem;margin:6px 8px 0 0;font:600 16px var(--sans);color:var(--paper);background:var(--ink);
border:1.5px solid var(--ink);border-radius:6px;cursor:pointer}
button:hover{background:var(--muted2)}
button.alt,button[value="nie"]{background:transparent;color:var(--ink)}button.alt:hover,button[value="nie"]:hover{background:var(--paper)}
p{margin:0 0 12px}b{font-weight:600}
.err{color:var(--stamp);border:1.5px solid var(--stamp);border-radius:6px;padding:8px 12px;font-weight:600}
.note{border:1px solid var(--rule);border-radius:6px;padding:8px 12px}
.hint{font-size:14px;color:var(--muted);margin:10px 0 0}
footer{max-width:28rem;margin:36px auto 0;border-top:1px solid var(--rule);padding-top:10px;font-size:14px;color:var(--muted)}
footer a{color:var(--muted);margin-right:16px}`;

/** The sign-up's required box (owner decision 2026-12-18, ADR 0004 § 3.5): unchecked, both documents open in a new tab.
 * The browser's `required` stops only the e-mail button (Google's has formnovalidate): server.mjs and the user-create
 * hook (invite.mjs) refuse a sign-up without it. */
export const TERMS_CHECKBOX = `<label class="check"><input type="checkbox" name="terms" value="tak" required> <span>Akceptuję ` +
  `<a href="/regulamin" target="_blank" rel="noopener">Regulamin</a> i ` +
  `<a href="/privacy" target="_blank" rel="noopener">Politykę prywatności</a></span></label>`;

// what the person sees when Better Auth sends them back from Google with an error (`?error=<code>`)
export const GOOGLE_ERRORS = {
  signup_disabled: "nie ma konta z tym adresem Google. Załóż je z kodem zaproszenia albo zaloguj się e-mailem i hasłem.",
  account_not_linked: "konto z tym adresem nie może zostać połączone z Google. Zaloguj się e-mailem i hasłem.",
  INVITE_REQUIRED: "rejestracja przez Google wymaga kodu zaproszenia; zacznij od nowa na stronie rejestracji.",
  INVITE_INVALID: "kod zaproszenia jest nieważny albo został już użyty.",
  TERMS_REQUIRED: "rejestracja wymaga akceptacji Regulaminu i Polityki prywatności; zacznij od nowa na stronie rejestracji.",
};

const BODIES = {
  "/sign-in": {
    title: "Logowanie",
    form: () => field("email", "E-mail", "email") + field("password", "Hasło", "password") + `<button>Zaloguj</button>` +
      googleButton("Zaloguj przez Google"),
    after: (q) => `<p><a href="/forgot-password">Nie pamiętasz hasła?</a></p>` +
      `<p>Nie masz konta? <a href="${withQuery("/sign-up", q)}">Załóż je z kodem zaproszenia</a>.</p>`,
  },
  "/sign-up": {
    title: "Rejestracja z zaproszeniem",
    form: () => field("invite", "Kod zaproszenia", "text", "off") + field("email", "E-mail (dowolny, będzie loginem)", "email") +
      field("password", "Hasło (co najmniej 8 znaków)", "password", "new-password") + TERMS_CHECKBOX +
      `<button>Załóż konto</button>` + googleButton("Załóż konto przez Google") +
      (config.GOOGLE ? `<p class="hint">Przez Google wystarczy kod zaproszenia.</p>` : ""),
    after: (q) => `<p>Masz już konto? <a href="${withQuery("/sign-in", q)}">Zaloguj się</a>.</p>`,
  },
  "/consent": {
    title: "Zgoda na dostęp",
    form: () => `<button name="accept" value="tak">Zezwól</button> <button name="accept" value="nie">Odmów</button>`,
    // only a query Better Auth signed is shown: one parameter added to the link and the page shows no client at all
    // (review M2). The redirect host is where the code goes, so the user sees it next to the client
    before: async (q) => {
      if (!(await verifyOAuthQueryParams(q, config.BETTER_AUTH_SECRET))) return null;
      const p = new URLSearchParams(q);
      return `<p>Aplikacja <b>${escape(p.get("client_id"))}</b> prosi o dostęp do Twojego konta w przetargach` +
        ` (zakres: ${escape(p.get("scope") || "domyślny")}). Po zgodzie wrócisz do <b>${escape(new URL(p.get("redirect_uri")).host)}</b>.` +
        ` Zgoda pozwoli jej czytać i zapisywać Twój profil i Twoje opinie o przetargach.</p>`;
    },
  },
  "/forgot-password": {
    title: "Nowe hasło",
    before: async () => `<p>Podaj adres e-mail konta. Wyślemy na niego link do ustawienia nowego hasła.</p>`,
    form: () => field("email", "E-mail", "email") + `<button>Wyślij link</button>`,
    after: () => `<p><a href="/sign-in">Wróć do logowania</a></p>`,
  },
  "/reset-password": {
    title: "Ustaw nowe hasło",
    form: (token) => `<input type="hidden" name="token" value="${escape(token)}">` +
      field("password", "Nowe hasło (co najmniej 8 znaków)", "password", "new-password") + `<button>Ustaw hasło</button>`,
    after: () => `<p><a href="/forgot-password">Poproś o nowy link</a></p>`,
  },
};

// no script, no framing, no outside resource, no web font. No form-action: the forms' answers redirect to the OAuth
// client (consent) and to Google, which form-action would have to list. The signed query sits in the URL, so the
// referrer is the origin alone ("strict-origin"): never the path or query, which a proxy's access log would keep. Not
// "no-referrer": under it a browser posts the form with `Origin: null` and Better Auth refuses it ("Missing or null
// Origin"), so no person could sign in, sign up or consent
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin",
};

/** One page. `notice` replaces the form (a request done, e.g. "link sent"); `token` is the reset token. */
export async function page(path, { q = "", error, status = 200, notice, token = "" } = {}) {
  const intro = BODIES[path].before ? await BODIES[path].before(q) : "";
  const b = intro === null
    ? { title: "Nieważny link", form: null, after: () => "<p>Wróć do aplikacji i połącz się jeszcze raz.</p>" }
    : BODIES[path];
  if (intro === null) status = 400;
  const form = !notice && b.form
    ? `<form method="post" action="${path}"><input type="hidden" name="oauth_query" value="${escape(q)}">${b.form(token)}</form>`
    : "";
  const html = `<!doctype html><html lang="pl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${b.title} · przetargi</title>
<style>${STYLE}</style></head><body>
<header class="mast"><a class="brand" href="/">przetargi<span>.</span></a><a href="/privacy">Prywatność</a></header>
<main><h1>${b.title}</h1>${notice ? "" : intro ?? ""}${error ? `<p class="err">Nie udało się: ${escape(error)}</p>` : ""}
${notice ? `<p class="note">${notice}</p>` : ""}${form}
${b.after ? b.after(q) : ""}</main>
<footer><a href="/regulamin">Regulamin</a><a href="/privacy">Prywatność</a></footer></body></html>`;
  return new Response(html, { status, headers: HEADERS });
}
