import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { config } from "./config.mjs";

// The three pages Better Auth's authorize endpoint redirects to, as plain server-rendered HTML. `oauthQuery` is the
// signed authorization request the page was opened with; it goes back unchanged in a hidden field.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const field = (name, label, type) =>
  `<label>${label}<input name="${name}" type="${type}" required autocomplete="${type === "password" ? "current-password" : "on"}"></label>`;

// the landing page's gazette brand (src/przetargi/web/landing.html), light and dark
const STYLE = `
@font-face { font-family: "Fraunces"; font-weight: 600; font-display: swap; src: url(/fonts/Fraunces-SemiBold.woff2) format("woff2"); }
@font-face { font-family: "Fraunces"; font-weight: 800; font-display: swap; src: url(/fonts/Fraunces-ExtraBold.woff2) format("woff2"); }
@font-face { font-family: "IBM Plex Sans"; font-weight: 400; font-display: swap; src: url(/fonts/IBMPlexSans-Regular-Latin1.woff2) format("woff2");
  unicode-range: U+0020-007E, U+00A0-00FF, U+0131, U+0152-0153, U+02C6, U+02DA, U+02DC, U+2013-2014, U+2018-201A, U+201C-201E, U+2020-2022, U+2026, U+2030, U+2039-203A, U+2044, U+20AC, U+2122, U+2212, U+FB01-FB02; }
@font-face { font-family: "IBM Plex Sans"; font-weight: 400; font-display: swap; src: url(/fonts/IBMPlexSans-Regular-Latin2.woff2) format("woff2");
  unicode-range: U+0100-0101, U+0104-0130, U+0132-0151, U+0154-017F, U+018F, U+0192, U+01A0-01A1, U+01AF-01B0, U+01FA-01FF, U+0218-021B, U+0237, U+0259, U+1E80-1E85, U+1E9E, U+20A1, U+20A4, U+20A6, U+20A8-20AA, U+20AD-20AE, U+20B1-20B2, U+20B4-20B5, U+20B8-20BA, U+20BD, U+20BF; }
@font-face { font-family: "IBM Plex Sans"; font-weight: 600; font-display: swap; src: url(/fonts/IBMPlexSans-SemiBold-Latin1.woff2) format("woff2");
  unicode-range: U+0020-007E, U+00A0-00FF, U+0131, U+0152-0153, U+02C6, U+02DA, U+02DC, U+2013-2014, U+2018-201A, U+201C-201E, U+2020-2022, U+2026, U+2030, U+2039-203A, U+2044, U+20AC, U+2122, U+2212, U+FB01-FB02; }
@font-face { font-family: "IBM Plex Sans"; font-weight: 600; font-display: swap; src: url(/fonts/IBMPlexSans-SemiBold-Latin2.woff2) format("woff2");
  unicode-range: U+0100-0101, U+0104-0130, U+0132-0151, U+0154-017F, U+018F, U+0192, U+01A0-01A1, U+01AF-01B0, U+01FA-01FF, U+0218-021B, U+0237, U+0259, U+1E80-1E85, U+1E9E, U+20A1, U+20A4, U+20A6, U+20A8-20AA, U+20AD-20AE, U+20B1-20B2, U+20B4-20B5, U+20B8-20BA, U+20BD, U+20BF; }
:root{--paper:#F4EFE4;--sheet:#FFFDF8;--ink:#1B1A17;--muted:#5C564C;--muted2:#4A453D;--rule:#CFC6B4;--stamp:#B3261E;
--link:#9E2A1F;--link-hover:#6E1A12;--shadow:#1B1A17;--display:"Fraunces",Georgia,"Times New Roman",serif;
--sans:"IBM Plex Sans",system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}
@media (prefers-color-scheme: dark){:root{--paper:#1C1A16;--sheet:#26231D;--ink:#EDE6D6;--muted:#B5AC9A;--muted2:#D2C9B6;
--rule:#4A453D;--stamp:#F2877B;--link:#F4A493;--link-hover:#FFC9BC;--shadow:#0B0A08;color-scheme:dark}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 var(--sans);padding:22px 20px 60px}
a{color:var(--link);text-underline-offset:3px}a:hover{color:var(--link-hover)}
a:focus-visible,input:focus-visible,button:focus-visible{outline:2px solid var(--stamp);outline-offset:2px}
.mast,main{max-width:28rem;margin:0 auto}
.dateline{display:flex;justify-content:space-between;gap:12px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.dateline a{color:var(--ink);font-weight:600;text-decoration:none}
.plate{border-top:3px solid var(--ink);border-bottom:1px solid var(--ink);margin-top:10px;padding:10px 0 8px}
.brand{font-family:var(--display);font-weight:800;font-size:40px;letter-spacing:-.03em;line-height:1;color:var(--ink);text-decoration:none}
.brand span{color:var(--stamp)}.brand:hover{color:var(--ink)}
main{margin-top:32px}
h1{font-family:var(--display);font-weight:600;font-size:32px;line-height:1.1;letter-spacing:-.02em;margin:0 0 18px}
form{background:var(--sheet);border:1px solid var(--rule);box-shadow:5px 5px 0 var(--shadow);padding:20px 22px 22px;margin:18px 0 22px}
label{display:block;margin:0 0 14px;font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
input{display:block;width:100%;margin-top:5px;padding:.6rem .7rem;font:16px var(--sans);letter-spacing:normal;text-transform:none;
color:var(--ink);background:var(--paper);border:1px solid var(--rule);border-bottom:2px solid var(--ink);border-radius:0}
button{min-height:46px;padding:.6rem 1.4rem;margin:6px 8px 0 0;font:600 16px var(--sans);color:var(--paper);background:var(--ink);border:1.5px solid var(--ink);border-radius:0;cursor:pointer}
button:hover{background:var(--muted2)}
button[value="nie"]{background:transparent;color:var(--ink)}button[value="nie"]:hover{background:var(--paper)}
p{margin:0 0 12px}b{font-weight:600}
.err{color:var(--stamp);border:1.5px solid var(--stamp);padding:8px 12px;font-weight:600}`;

const BODIES = {
  "/sign-in": {
    title: "Logowanie",
    form: field("email", "E-mail", "email") + field("password", "Hasło", "password") + `<button>Zaloguj</button>`,
    after: (q) => `<p>Nie masz konta? <a href="/sign-up${q ? `?${esc(q)}` : ""}">Załóż je z kodem zaproszenia</a>.</p>`,
  },
  "/sign-up": {
    title: "Rejestracja z zaproszeniem",
    form: field("invite", "Kod zaproszenia", "text") + field("email", "E-mail (ten, na który przyszło zaproszenie)", "email") +
      field("password", "Hasło (co najmniej 8 znaków)", "password") + `<button>Załóż konto</button>`,
    after: (q) => `<p>Masz już konto? <a href="/sign-in${q ? `?${esc(q)}` : ""}">Zaloguj się</a>.</p>`,
  },
  "/consent": {
    title: "Zgoda na dostęp",
    form: `<button name="accept" value="tak">Zezwól</button> <button name="accept" value="nie">Odmów</button>`,
    // only a query Better Auth signed is shown: one parameter added to the link and the page shows no client at all
    // (review M2). The redirect host is where the code goes, so the user sees it next to the client
    before: async (q) => {
      if (!(await verifyOAuthQueryParams(q, config.BETTER_AUTH_SECRET))) return null;
      const p = new URLSearchParams(q);
      return `<p>Aplikacja <b>${esc(p.get("client_id"))}</b> prosi o dostęp do Twojego konta w przetargach` +
        ` (zakres: ${esc(p.get("scope") || "domyślny")}). Po zgodzie wrócisz do <b>${esc(new URL(p.get("redirect_uri")).host)}</b>.` +
        ` Zgoda pozwoli jej czytać i zapisywać Twój profil i oceny.</p>`;
    },
  },
};

// no script, no framing, no outside resource: the brand fonts are the app's (/fonts on the same origin, behind the proxy). The signed query sits in the URL, so the referrer is the origin alone
// ("strict-origin"): never the path or query, which a proxy's access log would keep. Not "no-referrer": under it a
// browser posts the form with `Origin: null` and Better Auth refuses it ("Missing or null Origin"), so no person could
// sign in, sign up or consent
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin",
};

export async function page(path, oauthQuery, error, status = 200) {
  const q = oauthQuery || "";
  const intro = BODIES[path].before ? await BODIES[path].before(q) : "";
  const b = intro === null
    ? { title: "Nieważny link", form: "", after: () => "<p>Wróć do aplikacji i połącz się jeszcze raz.</p>" }
    : BODIES[path];
  if (intro === null) status = 400;
  const html = `<!doctype html><html lang="pl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${b.title} · przetargi</title>
<style>${STYLE}</style></head><body>
<header class="mast"><div class="dateline"><span>Wydanie codzienne · 06:30</span><a href="/privacy">Prywatność</a></div>
<div class="plate"><a class="brand" href="/">przetargi<span>.</span></a></div></header>
<main><h1>${b.title}</h1>${intro ?? ""}${error ? `<p class="err">Nie udało się: ${esc(error)}</p>` : ""}
${b.form && `<form method="post" action="${path}"><input type="hidden" name="oauth_query" value="${esc(q)}">${b.form}</form>`}
${b.after ? b.after(q) : ""}</main></body></html>`;
  return new Response(html, { status, headers: HEADERS });
}
