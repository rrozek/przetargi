import escape from "lodash/escape.js";
import { config } from "./config.mjs";

// Mails the auth service sends go through app.mail_outbox (ADR 0004 § 3.1): this service only appends a rendered
// mail; `przetargi mail-outbox` in the job container prints and deletes due rows and deploy/mail-outbox.sh sends each
// with SES on the host (containers do not reach IMDS). A row holds the address and the mail, nothing else of the user.

// the reset link's lifetime, in seconds: Better Auth's token and the mail's wording use the same value
export const RESET_TOKEN_SECONDS = 3600;

// each site's mails in the colours of its invite mail (src/web/invite-mail.html, src/web/grants/invite-mail.html)
const RED = { paper: "#F4EFE4", ink: "#1B1A17", muted: "#4A453D", foot: "#5C564C", rule: "#CFC6B4", dot: "#B3261E", link: "#9E2A1F" };
const GREEN = { paper: "#EDF2EE", ink: "#14201A", muted: "#3A4840", foot: "#4F5E55", rule: "#BECBC2", dot: "#0F6B45", link: "#0F6240" };

/** The password-reset mail, naming the site it was asked for on: Polish, plain text and HTML (the invite mail's look, src/web/invite-mail.*). */
export function resetMail(token) {
  const { brand, in: inSite } = config.SITE;
  const c = config.SITE.dot ? GREEN : RED;
  const link = `${config.BASE_URL}/reset-password?token=${encodeURIComponent(token)}`;
  const subject = `Ustaw nowe hasło w ${inSite}`;
  const text = `${subject}

Ktoś (pewnie Ty) poprosił o ustawienie nowego hasła do konta w ${inSite} na ten adres e-mail.
Otwórz ten link i wpisz nowe hasło:

    ${link}

Link działa godzinę i tylko raz. Po zmianie hasła wylogujemy Cię ze wszystkich przeglądarek.

Jeśli to nie Ty, zignoruj tę wiadomość: hasło się nie zmieni.

--
${brand}: ${config.BASE_URL}
Prywatność: ${config.BASE_URL}/privacy
`;
  const l = escape(link);
  const base = escape(config.BASE_URL);
  const html = `<!DOCTYPE html>
<html lang="pl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only">
<title>${escape(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${c.paper};color:${c.ink};font:16px/1.6 -apple-system,'Segoe UI',Roboto,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${c.paper};">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;">
<tr><td style="border-top:3px solid ${c.ink};border-bottom:1px solid ${c.ink};padding:12px 0 8px;">
  <a href="${base}" style="font-weight:800;font-size:32px;letter-spacing:-0.02em;line-height:1;color:${c.ink};text-decoration:none;">${brand}<span style="color:${c.dot};">.</span></a>
</td></tr>
<tr><td style="padding:28px 0 8px;">
  <h1 style="font-weight:600;font-size:26px;line-height:1.2;margin:0 0 14px;">${escape(subject)}</h1>
  <p style="margin:0 0 18px;">Ktoś (pewnie Ty) poprosił o ustawienie nowego hasła do konta w ${inSite} na ten adres e-mail.</p>
  <p style="margin:0 0 22px;"><a href="${l}" style="display:inline-block;padding:12px 22px;background:${c.ink};color:${c.paper};font-weight:600;text-decoration:none;">Ustaw nowe hasło</a></p>
  <p style="margin:0 0 10px;font-size:14px;color:${c.muted};">Albo skopiuj link do przeglądarki:<br><span style="word-break:break-all;">${l}</span></p>
  <p style="margin:0 0 10px;font-size:14px;color:${c.muted};">Link działa godzinę i tylko raz. Po zmianie hasła wylogujemy Cię ze wszystkich przeglądarek.</p>
  <p style="margin:0 0 10px;font-size:14px;color:${c.muted};">Jeśli to nie Ty, zignoruj tę wiadomość: hasło się nie zmieni.</p>
</td></tr>
<tr><td style="border-top:1px solid ${c.rule};padding:14px 0;font-size:13px;color:${c.foot};">
  <a href="${base}" style="color:${c.link};">${brand}</a> · <a href="${base}/privacy" style="color:${c.link};">Prywatność</a>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
  return { subject, text, html };
}

/** Better Auth's emailAndPassword.sendResetPassword: one outbox row; the URL Better Auth built is not used (its GET
 * hop needs a redirect target), the link goes straight to this service's /reset-password page. */
export const sendResetPassword = (pool) => async ({ user, token }) => {
  const { subject, text, html } = resetMail(token);
  await pool.query("INSERT INTO app.mail_outbox(address, subject, text, html) VALUES ($1, $2, $3, $4)",
    [String(user.email).trim().toLowerCase(), subject, text, html]);
};
