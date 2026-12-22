import escape from "lodash/escape.js";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { config } from "./config.mjs";

// The pages of the auth service as plain server-rendered HTML: the three Better Auth's authorize endpoint redirects to
// (sign-in, sign-up, consent), the password reset (ADR 0004 § 3.1) and /join (ADR 0008 § 3). The words that name the
// product are products.json's (config.SITE). `q` is the signed authorization request the
// page was opened with; it goes back unchanged in a hidden field. No script runs in them (CSP below): everything a
// person needs to see (the invite code's state, an error at its field) is rendered by the server, also the refusal of
// „Kontynuuj z Google” without the ticked box (one round trip, before anything goes to Google).

/** The password bounds Better Auth enforces (its defaults), shown at the field and set on the input. */
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;

/** Whether `q` is an authorization request Better Auth signed for this site. The two sites sign with one secret, so a request
 * for the other site's MCP server is told apart by its `resource`. */
export const signedHere = async (q) => (await verifyOAuthQueryParams(q, config.BETTER_AUTH_SECRET)) &&
  new URLSearchParams(q).getAll("resource").every((r) => r.replace(/\/+$/, "") === config.MCP_RESOURCE_URL);

const withQuery = (path, q) => `${path}${q ? `?${escape(q)}` : ""}`;

/** An error as the page shows it: at its field (`field`), else above the form; `link` is an action next to it
 * (e.g. „Zaloguj się” when the e-mail has an account). A plain string is a page-level error. */
const asError = (e) => (typeof e === "string" ? { text: e } : e ?? null);
const errorHtml = (e) => escape(e.text) + (e.link ? ` <a href="${escape(e.link.href)}">${escape(e.link.label)}</a>` : "");

/** One labelled input. `hint` is trusted HTML ({html, ok}); the error of this field, when there is one, goes under it
 * and is announced (role=alert). */
function input({ name, label, type = "text", autocomplete, value = "", hint, err, aside = "", attrs = "" }) {
  const mine = err?.field === name ? err : null;
  const described = [mine && `${name}-err`, hint && `${name}-hint`].filter(Boolean).join(" ");
  return `<div class="field"><div class="row"><label for="${name}">${label}</label>${aside}</div>` +
    `<input id="${name}" name="${name}" type="${type}" autocomplete="${autocomplete}" required${attrs}` +
    (value ? ` value="${escape(value)}"` : "") + (described ? ` aria-describedby="${described}"` : "") +
    (mine ? ` aria-invalid="true"` : "") + `>` +
    (mine ? `<p class="field-err" id="${name}-err" role="alert">${errorHtml(mine)}</p>` : "") +
    (hint ? `<p class="hint${hint.ok ? " ok" : ""}" id="${name}-hint">${hint.html}</p>` : "") + `</div>`;
}

// Google's "G" (its sign-in branding guidelines: the four-colour mark on a neutral button)
const G_LOGO = `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 48 48"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.2-.1-2.3-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.2-.1-2.3-.4-3.5z"/></svg>`;

// The Google button is a second submit button of the same form (it needs the invite and the ticked box of the
// sign-up, not the e-mail or password, so `formnovalidate`). It comes first on the page, and the first submit button
// of a form is the one Enter in a field presses: an invisible e-mail button before it keeps Enter on the e-mail path.
const google = () => config.GOOGLE
  ? `<button class="implicit" tabindex="-1" aria-hidden="true"></button>` +
    `<button class="google" name="via" value="google" formnovalidate>${G_LOGO}<span>Kontynuuj z Google</span></button>` +
    `<div class="or" role="separator"><span>lub e-mailem</span></div>`
  : "";

// the brand's dot in the site's own colour (products.json `dot`, the landing's --stamp), else the panel's red
const DOT = config.SITE.dot ?? { light: "var(--destructive)", dark: "var(--destructive)" };

// ADR 0004 req 10: the system UI font stack (no web fonts), light and dark; the colours are the panel's tokens
// (panel/src/index.css), so the sign-up and the panel look like one product
const STYLE = `
:root{--bg:oklch(.97 0 0);--card:oklch(1 0 0);--fg:oklch(.145 0 0);--muted:oklch(.5 0 0);--border:oklch(.922 0 0);
--input:oklch(.87 0 0);--primary:oklch(.205 0 0);--primary-fg:oklch(.985 0 0);--accent:oklch(.97 0 0);
--dot:${DOT.light};--destructive:oklch(.577 .245 27.325);--ok:oklch(.527 .154 150.069);--ring:oklch(.708 0 0);--radius:.625rem;
--sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Noto Sans",sans-serif}
@media (prefers-color-scheme: dark){:root{--bg:oklch(.145 0 0);--card:oklch(.205 0 0);--fg:oklch(.985 0 0);
--muted:oklch(.708 0 0);--border:oklch(1 0 0 / 10%);--input:oklch(1 0 0 / 18%);--primary:oklch(.922 0 0);
--primary-fg:oklch(.205 0 0);--accent:oklch(.269 0 0);--dot:${DOT.dark};--destructive:oklch(.704 .191 22.216);--ok:oklch(.792 .209 151.711);
--ring:oklch(.556 0 0);color-scheme:dark}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--fg);font:15px/1.5 var(--sans)}
.wrap{max-width:27rem;margin:0 auto;padding:40px 16px 28px}
.brand{display:block;width:fit-content;margin:0 auto 20px;font-weight:700;font-size:22px;letter-spacing:-.02em;color:var(--fg);text-decoration:none}
.brand span{color:var(--dot)}
.card{background:var(--card);border:1px solid var(--border);border-radius:calc(var(--radius) * 1.4);padding:28px 24px;
box-shadow:0 1px 3px oklch(0 0 0 / 6%)}
h1{font-size:22px;font-weight:600;letter-spacing:-.01em;line-height:1.25;margin:0 0 6px}
.lead{color:var(--muted);margin:0 0 20px}
p{margin:0 0 12px}b{font-weight:600}
a{color:var(--fg);text-underline-offset:3px}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.field{margin:0 0 16px}
.row{display:flex;justify-content:space-between;align-items:baseline;gap:8px}
label{font-size:14px;font-weight:500}
.row a{font-size:13px;color:var(--muted)}
input[type=text],input[type=email],input[type=password]{display:block;width:100%;margin-top:6px;height:42px;padding:0 12px;
font:16px var(--sans);color:var(--fg);background:transparent;border:1px solid var(--input);border-radius:calc(var(--radius) * .8)}
input[name=invite]{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:15px;letter-spacing:.02em}
input[aria-invalid=true]{border-color:var(--destructive)}
.hint{font-size:13px;color:var(--muted);margin:6px 0 0}
.hint.ok{color:var(--ok);font-weight:500}
.field-err{font-size:13px;color:var(--destructive);font-weight:500;margin:6px 0 0}
label.check{display:flex;gap:10px;align-items:flex-start;font-weight:400;margin:2px 0 4px}
label.check input{width:18px;height:18px;margin:1px 0 0;flex:none;accent-color:var(--primary)}
.terms{margin:0 0 20px}
button{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;min-height:44px;padding:0 16px;
font:500 15px var(--sans);border-radius:calc(var(--radius) * .8);border:1px solid transparent;cursor:pointer}
button.primary{background:var(--primary);color:var(--primary-fg)}
button.primary:hover{opacity:.9}
button.google,button.secondary{background:var(--card);color:var(--fg);border-color:var(--input)}
button.google:hover,button.secondary:hover{background:var(--accent)}
button.implicit{position:absolute;left:-9999px;width:1px;min-height:0;height:1px;padding:0;overflow:hidden}
.actions{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.or{display:flex;align-items:center;gap:12px;margin:18px 0;color:var(--muted);font-size:13px}
.or::before,.or::after{content:"";flex:1;border-top:1px solid var(--border)}
.err{color:var(--destructive);border:1px solid var(--destructive);border-radius:calc(var(--radius) * .8);padding:10px 12px;font-weight:500}
.note{background:var(--accent);border-radius:calc(var(--radius) * .8);padding:10px 12px;font-size:14px}
.merge{display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:0 0 14px}.merge dt{font-weight:600;color:var(--muted)}.merge dd{margin:0;overflow-wrap:anywhere}
.switch{text-align:center;margin:20px 0 0;font-size:14px;color:var(--muted)}
.switch a{font-weight:500}
button.link{display:inline;width:auto;min-height:0;padding:0;border:0;background:none;color:var(--fg);font:500 14px var(--sans);
text-decoration:underline;text-underline-offset:3px}
.invite-ok{margin:0 0 16px}.invite-ok .hint{margin:0 0 6px}
details summary{font-size:13px;color:var(--muted);cursor:pointer;width:fit-content}
details[open] summary{margin-bottom:8px}
.hint.consent-to{margin:0 0 20px}
footer{display:flex;justify-content:center;gap:16px;margin-top:24px;font-size:13px}
footer a{color:var(--muted)}
@media (max-width:480px){.wrap{padding-top:24px}.card{padding:22px 18px}}`;

/** The sign-up's required box (owner decision 2026-12-18, ADR 0004 § 3.5): unchecked, both documents open in a new tab.
 * The browser's `required` stops only the e-mail button (Google's has formnovalidate): server.mjs and the user-create
 * hook (invite.mjs) refuse a sign-up without it. */
export const TERMS_CHECKBOX = `<label class="check"><input type="checkbox" name="terms" value="tak" required> <span>Akceptuję ` +
  `<a href="/terms" target="_blank" rel="noopener">Regulamin</a> i ` +
  `<a href="/privacy" target="_blank" rel="noopener">Politykę prywatności</a></span></label>`;

/** The sign-up's box refused with „Kontynuuj z Google”: the person ticks it and clicks the same button again. */
export const TERMS_FOR_GOOGLE = "zaznacz akceptację Regulaminu i Polityki prywatności, potem kliknij ponownie Kontynuuj z Google.";

/** The same words wherever the other site's code is entered: the sign-up, its Google way, /join. */
export const OTHER_SITES_CODE = `to jest kod do ${config.OTHER.to}; tutaj wpisz kod do ${config.SITE.to}`;

// what the person sees when Better Auth sends them back from Google with an error (`?error=<code>`): the sign-up's own
// refusals at their field, on the sign-up page reopened with the invite code (server.mjs carries it through Google)
export const GOOGLE_ERRORS = {
  signup_disabled: "nie ma konta z tym adresem Google. Załóż je z kodem zaproszenia albo zaloguj się e-mailem i hasłem.",
  account_not_linked: "konto z tym adresem nie może zostać połączone z Google. Zaloguj się e-mailem i hasłem.",
  INVITE_REQUIRED: { field: "invite", text: "wpisz kod zaproszenia z e-maila, potem kliknij ponownie Kontynuuj z Google." },
  INVITE_INVALID: { field: "invite", text: "kod zaproszenia jest nieważny albo został już użyty." },
  INVITE_OTHER_SITE: { field: "invite", text: `${OTHER_SITES_CODE}.` },
  TERMS_REQUIRED: { field: "terms", text: TERMS_FOR_GOOGLE },
};

/** The invite code: from the invite link and unused (`invite.valid`), a line saying it is accepted with the field folded
 * under „zmień kod” (it still goes with the form); else the field with where to find a code. */
function inviteField({ values, err, invite }) {
  const code = values.invite ?? invite?.code;
  const field = (hint) => input({ name: "invite", label: "Kod zaproszenia", autocomplete: "off", value: code, err, hint,
    attrs: ` spellcheck="false" autocapitalize="off"` });
  if (!invite?.valid || err?.field === "invite") return field({ html: "Jest w e-mailu z zaproszeniem." });
  return `<div class="invite-ok"><p class="hint ok"><span aria-hidden="true">✓</span> Zaproszenie przyjęte. ` +
    `Kod jest jednorazowy, konto założysz na dowolny e-mail` +
    `${config.GOOGLE ? " lub kontem Google" : ""}.</p><details><summary>zmień kod</summary>${field()}</details></div>`;
}

/** The terms box of the sign-up and of /join, and when it was refused its error, tied to it (aria-invalid, aria-describedby). */
function termsField(err) {
  if (err?.field !== "terms") return `<div class="terms">${TERMS_CHECKBOX}</div>`;
  return `<div class="terms">${TERMS_CHECKBOX.replace(" required>", ` required aria-invalid="true" aria-describedby="terms-err">`)}` +
    `<p class="field-err" id="terms-err" role="alert">${errorHtml(err)}</p></div>`;
}

/** The consent's question: who asks (the client's registered name, from its CIMD `client_name`), for which account,
 * what it may do, and where the answer goes (small). */
function consentText(p, consent) {
  const host = (s) => { try { return new URL(s).host; } catch { return s; } };
  const app = consent?.name || host(p.get("client_id") ?? "");
  const account = consent?.email ? `: <b>${escape(consent.email)}</b>` : "";
  // the two sites' servers read and write different things (ADR 0007); both sentences are the ones the owner approved,
  // word for word, „konta przetargi” on the tenders site and „konta dotacje” on the grants one (owner, 2026-12-21): a legal
  // control, changed only with the owner's yes (CLAUDE.md)
  return `<p><b>${escape(app)}</b> prosi o dostęp do Twojego konta ${config.SITE.brand}${account}. Będzie mógł ${config.SITE.consent}.</p>` +
    `<p class="hint consent-to">Po zgodzie wrócisz do ${escape(host(p.get("redirect_uri") ?? ""))}.</p>`;
}

/** „Nie to konto?”: its own form, posted to the page it is on (the proxy routes only the pages' paths here). */
const otherAccount = (path, q) => `<form class="switch" method="post" action="${path}">` +
  `<input type="hidden" name="oauth_query" value="${escape(q)}">Nie to konto? ` +
  `<button class="link" name="switch" value="tak">Wyloguj się i zaloguj innym</button></form>`;

const BODIES = {
  "/sign-in": {
    title: "Zaloguj się",
    lead: config.SITE.signIn,
    form: ({ values, err }) => google() +
      input({ name: "email", label: "E-mail", type: "email", autocomplete: "email", value: values.email, err }) +
      input({ name: "password", label: "Hasło", type: "password", autocomplete: "current-password", err,
        aside: `<a href="/forgot-password">Nie pamiętasz hasła?</a>` }) +
      `<button class="primary">Zaloguj się</button>`,
    after: (q) => `<p class="switch">Masz zaproszenie? <a href="${withQuery("/sign-up", q)}">Załóż konto</a></p>`,
  },
  "/sign-up": {
    title: "Załóż konto",
    lead: config.SITE.signUp,
    // without a code from the invite link: the service is invite-only, and where the code is
    before: async (_q, { values, invite }) => invite || values.invite ? "" :
      `<p class="note">${config.SITE.brand} działa na zaproszenia: konto założysz z kodem z e-maila z zaproszeniem. Nie masz go?` +
      ` Poproś o zaproszenie osobę, która poleciła Ci serwis.</p>`,
    form: ({ values, err, invite }) => inviteField({ values, err, invite }) + termsField(err) + google() +
      input({ name: "email", label: "E-mail", type: "email", autocomplete: "email", value: values.email, err,
        hint: { html: "Dowolny adres; będzie Twoim loginem." } }) +
      input({ name: "password", label: "Hasło", type: "password", autocomplete: "new-password", err,
        hint: { html: `Co najmniej ${PASSWORD_MIN} znaków.` }, attrs: ` minlength="${PASSWORD_MIN}" maxlength="${PASSWORD_MAX}"` }) +
      input({ name: "password2", label: "Powtórz hasło", type: "password", autocomplete: "new-password", err,
        attrs: ` minlength="${PASSWORD_MIN}" maxlength="${PASSWORD_MAX}"` }) +
      `<button class="primary">Załóż konto</button>`,
    after: (q) => `<p class="switch">Masz konto? <a href="${withQuery("/sign-in", q)}">Zaloguj się</a></p>`,
  },
  "/consent": {
    title: "Zgoda na dostęp",
    form: () => `<div class="actions"><button class="primary" name="accept" value="tak">Zezwól</button>` +
      `<button class="secondary" name="accept" value="nie">Odmów</button></div>`,
    // only a query Better Auth signed is shown: one parameter added to the link and the page shows no client at all
    // (review M2). The redirect host is where the code goes, so the user sees it next to the client. `consent` is the
    // signed-in account's e-mail and the client's name (server.mjs)
    before: async (q, { consent }) => {
      if (!(await signedHere(q))) return null;
      return consentText(new URLSearchParams(q), consent);
    },
    // another account: sign out, then the same authorization again (server.mjs, signOut), which asks to sign in
    after: (q) => otherAccount("/consent", q),
  },
  // a signed-in account without access to this site (ADR 0008 § 3): it is told that the account it has becomes one for
  // both sites before anything happens (owner, 2026-12-21), then enters this site's code and accepts its documents
  "/join": {
    title: `Dołącz do ${config.SITE.to}`,
    // `account.other`: it may use the other site; only then the page says so
    before: async (_q, { account }) => account.other
      ? `<p>Masz już konto w serwisie <b>${config.OTHER.brand}</b>: <b>${escape(account.email)}</b>.</p>` +
        `<p class="note">Po potwierdzeniu połączymy to konto z serwisem <b>${config.SITE.brand}</b>. Będzie to jedno konto dla obu` +
        ` serwisów, z tym samym logowaniem.</p>`
      : `<p>Twoje konto: <b>${escape(account.email)}</b>.</p>` +
        `<p class="note">Nie ma jeszcze dostępu do serwisu <b>${config.SITE.brand}</b>. Dostanie go po wpisaniu kodu zaproszenia.</p>`,
    // the account the page named goes back with the form: another one signed in meanwhile gets nothing (server.mjs)
    form: ({ values, err, account }) => `<input type="hidden" name="account" value="${escape(account.id)}">` + input({ name: "invite", label: `Kod zaproszenia do ${config.SITE.to}`, autocomplete: "off", value: values.invite, err,
      hint: { html: "Jest w e-mailu z zaproszeniem." }, attrs: ` spellcheck="false" autocapitalize="off"` }) + termsField(err) +
      `<button class="primary">Połącz konto i wejdź</button>`,
    after: (q) => otherAccount("/join", q),
  },
  // ADR 0008 § 5, merge.mjs: signed in as the account that stays, the person signs in here as the second one
  "/merge": {
    title: "Scal dwa konta",
    before: async (_q, { account }) => `<p>Jesteś zalogowany jako <b>${escape(account.email)}</b>. To konto zostanie.</p>` +
      `<p class="note">Zaloguj się poniżej na drugie konto, to, które chcesz scalić z tym. Jego dane przejdą na` +
      ` <b>${escape(account.email)}</b>, a ono samo zostanie usunięte razem ze swoim adresem e-mail i sposobem logowania.` +
      ` Zanim cokolwiek się stanie, pokażemy oba konta i poprosimy o potwierdzenie.</p>` +
      `<p class="note">${NO_MERGE_WITH_DATA}.</p>`,
    form: ({ values, err }) => google() +
      input({ name: "email", label: "E-mail drugiego konta", type: "email", autocomplete: "off", value: values.email, err }) +
      input({ name: "password", label: "Hasło drugiego konta", type: "password", autocomplete: "off", err }) +
      `<button class="primary" name="step" value="sign-in">Zaloguj się na drugie konto</button>`,
    after: () => `<p class="switch"><a href="/panel">Wróć do panelu</a></p>`,
  },
  "/merge/confirm": {
    title: "Potwierdź scalenie",
    action: "/merge",
    before: async (_q, { merging: m }) => `<dl class="merge">` +
      `<dt>Zostaje</dt><dd><b>${escape(m.a.email)}</b>: logujesz się do niego jak dotąd (${m.a.signIns}).</dd>` +
      `<dt>Usuwamy</dt><dd><b>${escape(m.b.email)}</b> razem z adresem e-mail i logowaniem (${m.b.signIns}): przestanie działać.</dd></dl>` +
      `<p>Na konto <b>${escape(m.a.email)}</b> przejdą z konta <b>${escape(m.b.email)}</b>: ` +
      [...m.moves.map((p) => MOVES[p]), "dostęp do serwisów, zaakceptowane dokumenty, historia tego, co Claude robił w serwisach, i rozmowy przesłane nam z panelu"].join("; ") + `.</p>` +
      (m.recordingOff ? `<p class="note">Na jednym z kont zapis przebiegu jest wyłączony: po scaleniu będzie wyłączony, a wcześniejszy zapis usuniemy.</p>` : "") +
      `<p class="note">Claude połączony z kontem <b>${escape(m.b.email)}</b> straci dostęp; połącz go znowu, logując się jako <b>${escape(m.a.email)}</b>.</p>` +
      `<p class="note"><b>Tego nie można cofnąć.</b></p>`,
    form: ({ merging: m }) => `<input type="hidden" name="a" value="${escape(m.a.id)}"><input type="hidden" name="b" value="${escape(m.b.id)}">` +
      `<div class="actions"><button class="primary" name="step" value="confirm">Scal konta</button>` +
      `<button class="secondary" name="step" value="cancel" formnovalidate>Anuluj</button></div>`,
  },
  "/merge/refused": {
    title: "Nie można scalić tych kont",
    action: "/merge",
    before: async (_q, { merging: m }) => `<p>${NO_MERGE_WITH_DATA}. Oba konta, <b>${escape(m.a.email)}</b> i <b>${escape(m.b.email)}</b>,` +
      ` mają dane w serwisie <b>${BRAND[m.conflict]}</b>.</p>` +
      `<p class="note">Nic się nie zmieniło: dalej jesteś zalogowany jako <b>${escape(m.a.email)}</b>, a konto <b>${escape(m.b.email)}</b> działa jak dotąd.</p>` +
      `<p class="note">Co możesz zrobić: korzystać z obu kont osobno, jak dotąd, albo napisać do nas (adres jest w <a href="/privacy">polityce` +
      ` prywatności</a>) i powiedzieć, które dane zachować.</p>`,
    form: () => `<button class="secondary" name="step" value="cancel" formnovalidate>Wróć do panelu</button>`,
  },
  "/merge/done": {
    title: "Konta scalone",
    before: async (_q, { merging: m }) => `<p role="status">Zostało jedno konto: <b>${escape(m.a.email)}</b>. Loguj się do niego jak dotąd.` +
      ` Konto <b>${escape(m.b.email)}</b> zostało usunięte.</p>`,
    after: () => `<p class="switch"><a href="/panel">Przejdź do panelu</a></p>`,
  },
  "/forgot-password": {
    title: "Nowe hasło",
    lead: "Podaj adres e-mail konta. Wyślemy na niego link do ustawienia nowego hasła.",
    form: ({ values, err }) => input({ name: "email", label: "E-mail", type: "email", autocomplete: "email", value: values.email, err }) +
      `<button class="primary">Wyślij link</button>`,
    after: () => `<p class="switch"><a href="/sign-in">Wróć do logowania</a></p>`,
  },
  "/reset-password": {
    title: "Ustaw nowe hasło",
    form: ({ token, err }) => `<input type="hidden" name="token" value="${escape(token)}">` +
      input({ name: "password", label: "Nowe hasło", type: "password", autocomplete: "new-password", err,
        hint: { html: `Co najmniej ${PASSWORD_MIN} znaków.` }, attrs: ` minlength="${PASSWORD_MIN}" maxlength="${PASSWORD_MAX}"` }) +
      `<button class="primary">Ustaw hasło</button>`,
    after: () => `<p class="switch"><a href="/forgot-password">Poproś o nowy link</a></p>`,
  },
};

// the accepted words of the terms (§ 4) and the privacy policy, owner 2026-12-21
export const NO_MERGE_WITH_DATA = "Nie scalamy kont, które mają dane w tym samym serwisie";
const BRAND = { tenders: "przetargi", grants: "dotacje" };
const MOVES = { tenders: "dane z serwisu przetargi (profil, opinie, analizy, teczka firmy i śledzone przetargi)", grants: "dane z serwisu dotacje (dane firmy i wnioski)" };

// no script, no framing, no outside resource, no web font. No form-action: the forms' answers redirect to the OAuth
// client (consent) and to Google, which form-action would have to list. The signed query, and on /sign-up the invite
// code of the invite link, sit in the URL, so the referrer is the origin alone ("strict-origin"): never the path or
// query, so neither reaches another site (the pages load nothing from one; Google gets the origin) nor a proxy's
// log of a later request. Not "no-referrer": under it a browser posts the form with `Origin: null` and Better Auth
// refuses it ("Missing or null Origin"), so no person could sign in, sign up or consent
export const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin",
};

/** One page. `notice` replaces the form (a request done, e.g. "link sent"); `token` is the reset token; `values` the
 * form's fields to show again after an error (never a password); `invite` the code of the invite link on /sign-up
 * and whether it is unused (`{code, valid}`); `account` the signed-in account on /join (`{id, email, other}`) and /merge;
 * `merging` what the merge pages name (merge.mjs); `cookies` Set-Cookie values the page carries. */
export async function page(path, { q = "", error, status = 200, notice, token = "", values = {}, invite, consent, account, merging, cookies = [] } = {}) {
  const err = asError(error);
  const intro = BODIES[path].before ? await BODIES[path].before(q, { values, invite, consent, account, merging }) : "";
  const b = intro === null
    ? { title: "Nieważny link", form: null, after: () => "<p>Wróć do aplikacji i połącz się jeszcze raz.</p>" }
    : BODIES[path];
  if (intro === null) status = 400;
  const form = !notice && b.form
    ? `<form method="post" action="${b.action ?? path}"><input type="hidden" name="oauth_query" value="${escape(q)}">` +
      `${b.form({ token, values, err, invite, account, merging })}</form>`
    : "";
  // an error of a field is shown at the field (when the page has that field); any other above the form
  const top = err && !(err.field && form.includes(`id="${err.field}-err"`)) ? `<p class="err" role="alert">Nie udało się: ${errorHtml(err)}</p>` : "";
  const html = `<!doctype html><html lang="pl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${b.title} · ${config.SITE.brand}</title>
<style>${STYLE}</style></head><body><div class="wrap">
<a class="brand" href="/">${config.SITE.brand}<span>.</span></a>
<main class="card"><h1>${b.title}</h1>${b.lead && !notice ? `<p class="lead">${b.lead}</p>` : ""}${notice ? "" : intro ?? ""}${top}
${notice ? `<p class="note" role="status">${notice}</p>` : ""}${form}
${b.after ? b.after(q) : ""}</main>
<footer><a href="/terms">Regulamin</a><a href="/privacy">Prywatność</a></footer></div></body></html>`;
  const headers = new Headers(HEADERS);
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(html, { status, headers });
}
