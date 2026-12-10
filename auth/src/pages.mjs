import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { config } from "./config.mjs";

// The three pages Better Auth's authorize endpoint redirects to, as plain server-rendered HTML. `oauthQuery` is the
// signed authorization request the page was opened with; it goes back unchanged in a hidden field.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const field = (name, label, type) =>
  `<label>${label}<input name="${name}" type="${type}" required autocomplete="${type === "password" ? "current-password" : "on"}"></label>`;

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

// no script, no framing, no outside resource. The signed query sits in the URL, so the referrer is the origin alone
// ("strict-origin"): never the path or query, which a proxy's access log would keep. Not "no-referrer": under it a
// browser posts the form with `Origin: null` and Better Auth refuses it ("Missing or null Origin"), so no person could
// sign in, sign up or consent
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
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
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem}
label{display:block;margin:.8rem 0}input{display:block;width:100%;padding:.5rem;font:inherit;box-sizing:border-box}
button{padding:.5rem 1.2rem;font:inherit;margin-top:.8rem}.err{color:#a00}</style></head><body>
<h1>${b.title}</h1>${intro ?? ""}${error ? `<p class="err">Nie udało się: ${esc(error)}</p>` : ""}
${b.form && `<form method="post" action="${path}"><input type="hidden" name="oauth_query" value="${esc(q)}">${b.form}</form>`}
${b.after ? b.after(q) : ""}</body></html>`;
  return new Response(html, { status, headers: HEADERS });
}
