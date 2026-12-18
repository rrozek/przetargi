import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import pg from "pg";
import { config } from "./config.mjs";
import { recordConsent, requireInvite } from "./invite.mjs";
import { RESET_TOKEN_SECONDS, sendResetPassword } from "./mail.mjs";

// Role `auth` has search_path = auth (deploy/init.sql), so Better Auth's tables and migrations stay in schema auth.
export const pool = new pg.Pool({ connectionString: config.AUTH_DATABASE_URL, max: 10 });

// The oauth-provider plugin's models holding what a user granted to a client; access tokens first (they may point at
// their refresh token)
const GRANT_MODELS = ["oauthAccessToken", "oauthRefreshToken", "oauthConsent"];

async function revokeOAuthGrants(userId) {
  const { adapter } = await auth.$context;
  for (const model of GRANT_MODELS) await adapter.deleteMany({ model, where: [{ field: "userId", value: userId }] });
}

export const auth = betterAuth({
  baseURL: config.BASE_URL,
  secret: config.BETTER_AUTH_SECRET,
  database: pool,
  // the JWT plugin's own /token would hand session JWTs (no typ: at+jwt) to anyone with a cookie
  disabledPaths: ["/token"],
  emailAndPassword: {
    enabled: true,
    // ADR 0004 § 3.1: the reset mail goes into app.mail_outbox (mail.mjs); a reset signs every browser out
    sendResetPassword: sendResetPassword(pool),
    resetPasswordTokenExpiresIn: RESET_TOKEN_SECONDS,
    revokeSessionsOnPasswordReset: true,
    // review B2: a reset also ends every MCP connector this account authorised: its refresh tokens, stored access
    // tokens and consents go, so a connector authorised by whoever knew the old password cannot refresh and is asked
    // for consent again. Access tokens issued as JWTs are not stored and live out their 15 minutes (accessTokenExpiresIn)
    onPasswordReset: async ({ user }) => revokeOAuthGrants(user.id),
  },
  // ADR 0004 § 3.2: Google only when config.mjs says so. It signs in an account already linked to Google (no
  // implicit linking, below); a new account through Google only from /sign-up, with requestSignUp and the invite
  // cookie (invite.mjs)
  socialProviders: config.GOOGLE
    ? { google: { ...config.GOOGLE, disableImplicitSignUp: true, prompt: "select_account" } }
    : {},
  // no implicit linking: local addresses are never verified, so a Google sign-in on an address someone registered with
  // a password would hand that account to the address's owner and the password to its registrant. A signed-in person
  // links Google from the panel (POST /api/auth/link-social), which needs their session (ADR 0004 § 3.2)
  account: { accountLinking: { enabled: true, trustedProviders: [], requireLocalEmailVerified: true } },
  // explicit, not left to NODE_ENV (review H2): the built-in rule allows 3 sign-in or sign-up attempts per 10 s per
  // client. get-session is exempt: the panel's calls arrive through the internal listener without a client address
  // and would share one bucket; it costs one indexed lookup and needs a signed cookie
  rateLimit: { enabled: true, customRules: { "/get-session": false } },
  // the client address is the proxy's X-Real-IP, which the proxy overwrites (deploy/README.md); without the header
  // every request shares one bucket per path, so the public port is never reached except through that proxy
  advanced: { ipAddress: { ipAddressHeaders: ["x-real-ip"] } },
  databaseHooks: { user: { create: { before: requireInvite(pool), after: recordConsent(pool) } } },
  plugins: [
    // Ed25519 is the plugin's default key pair; JWKS at /api/auth/jwks
    jwt({ disableSettingJwtHeader: true }),
    // the OAuth 2.1 authorization server, with the MCP resource as the only token audience.
    // Dynamic client registration stays off: mcp() enables it only when asked to.
    mcp({
      resource: config.MCP_RESOURCE_URL,
      loginPage: "/sign-in",
      consentPage: "/consent",
      // short-lived (ADR 0001 § 2, risk 9: revocation lag = this lifetime); clients refresh
      accessTokenExpiresIn: 900,
      // public MCP clients only: no client_credentials
      grantTypes: ["authorization_code", "refresh_token"],
      // no client is ever created, changed or listed through /oauth2/*-client by a signed-in user: only CIMD
      // clients exist (review M1; CIMD registration does not pass this hook)
      clientPrivileges: () => false,
    }),
    // only allowlisted client_id hosts are fetched, so a look-alike metadata document never reaches the consent page
    cimd({
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
      isMetadataDocumentUrlAllowed: (url) => config.ALLOWED_CLIENT_HOSTS.includes(new URL(url).hostname),
    }),
  ],
});
