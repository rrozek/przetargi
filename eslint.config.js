// Lint = the architecture rules of docs/architecture.md and ADR 0004, made static (owner, 2026-12-17: "pilnowali
// ogolnych zasad architektonicznych na poziomie statycznej analizy kodu przez zasady eslint"). Each message tells the
// next agent the fix. A rule is added when a concrete shortcut it stops has been seen or is named in ADR 0004 § Lint.
import tseslint from "typescript-eslint";

const BZP_URL = "https://ezamowienia.gov.pl/mo-board/api/v1/notice";

const URL_CPV = [
  {
    // R2
    selector: `Literal[value=/^https?:\\/\\//]:not([value='${BZP_URL}'])`,
    message: "R2: no URL literal in src/ but the BZP endpoint (fetch.ts); hosts come from config or an adapter's DOMAINS",
  },
  {
    selector: "TemplateElement[value.raw=/^https?:\\/\\//]",
    message: "R2: no URL literal in src/; hosts come from config or an adapter's DOMAINS",
  },
  {
    // R6
    // a Postgres SQLSTATE (five characters) is named SQLSTATE_<CONDITION>, the one digit string that is no CPV
    selector: "Literal[value=/^\\d{2,8}(-\\d)?$/]:not(VariableDeclarator[id.name=/^SQLSTATE_[A-Z_]+$/] > Literal[value=/^[0-9A-Z]{5}$/])",
    message: "R6: no CPV-like literal in code; CPV codes live in each user's profile (a Postgres error code: const SQLSTATE_<NAME>)",
  },
];
const CLOCK = [
  {
    selector: "NewExpression[callee.name='Date'][arguments.length=0]",
    message: "take `now` as a parameter (tests pin it); only src/cli.ts and src/server.ts read the clock",
  },
  {
    selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
    message: "take `now` as a parameter (tests pin it); only src/cli.ts and src/server.ts read the clock",
  },
  {
    selector: "MemberExpression[object.name='Temporal'][property.name='Now']",
    message: "take `now` as a parameter (tests pin it); only src/cli.ts and src/server.ts read the clock",
  },
];
const ESCAPE = [
  {
    selector: "Literal[regex.pattern=/\\[&<>/]",
    message: "escape HTML with lodash `escape` (or let React render), not a hand-written replace",
  },
];
const APP_SCHEMA = [
  {
    selector: "Literal[value=/\\bapp\\.(access|profile|feedback|assessment|card_set|report|market_report|dossier|bid|recording|deleted_user|invite|tool_call|mail_outbox|shared_conversation|terms_acceptance|grant_company|grant_application|grant_item)\\b/]",
    message: "schema app is read and written only in src/store.ts (per-user data, its lock and tombstone) and src/telemetry.ts (app.tool_call); add a function there",
  },
  {
    selector: "TemplateElement[value.raw=/\\bapp\\.(access|profile|feedback|assessment|card_set|report|market_report|dossier|bid|recording|deleted_user|invite|tool_call|mail_outbox|shared_conversation|terms_acceptance|grant_company|grant_application|grant_item)\\b/]",
    message: "schema app is read and written only in src/store.ts (per-user data, its lock and tombstone) and src/telemetry.ts (app.tool_call); add a function there",
  },
];
// ADR 0005: schema bk (Baza Konkurencyjności) has one home, src/bk.ts: its open rule (BK1), its writes and the rows
// cards.ts reads
const BK_RE = "/\\bbk\\.(notice|part|criterion)\\b/";
const BK_SCHEMA = [
  {
    selector: `Literal[value=${BK_RE}]`,
    message: "schema bk is read and written only in src/bk.ts (ADR 0005: the open rule BK1 and the rows cards.ts reads); add a function there",
  },
  {
    selector: `TemplateElement[value.raw=${BK_RE}]`,
    message: "schema bk is read and written only in src/bk.ts (ADR 0005: the open rule BK1 and the rows cards.ts reads); add a function there",
  },
];
// ADR 0007: schema grants has one home, src/grants/calls.ts: its open rule (G1), the run that fills it and its reads
const GRANTS_SCHEMA = ["Literal[value=%]", "TemplateElement[value.raw=%]"].map((s) => ({
  selector: s.replace("%", "/\\bgrants\\.(call|document|source_run)\\b/"),
  message: "schema grants is read and written only in src/grants/calls.ts (ADR 0007: the open rule G1); add a function there",
}));

// review M4: times come from the `now` parameter, not the database's clock; one `as unknown as` or `<T = any>` lifts
// the type check it stands in
const SQL_NOW = /\bnow\(\)/i;
const M4 = [
  {
    selector: `Literal[value=${SQL_NOW}]`,
    message: "no now() in SQL: take `now` as a parameter and pass it as $n (tests pin it); the clock is read only in src/cli.ts and src/server.ts",
  },
  {
    selector: `TemplateElement[value.raw=${SQL_NOW}]`,
    message: "no now() in SQL: take `now` as a parameter and pass it as $n (tests pin it); the clock is read only in src/cli.ts and src/server.ts",
  },
  {
    selector: "TSAsExpression[expression.type='TSAsExpression'][expression.typeAnnotation.type='TSUnknownKeyword']",
    message: "no `as unknown as`: parse with zod, or type the value where it is made",
  },
  {
    selector: "TSTypeParameter[default.type='TSAnyKeyword']",
    message: "no `= any` type parameter default: default to `unknown` (or a row type) and let the caller name T",
  },
];

// one home per domain concern: the module that may import a package or a node built-in
const only = (name, where, why) => ({ name, message: `${name} only in ${where}: ${why}` });
const IMPORTS = [
  { ...only("pg", "src/db.ts", "take `Queryable`/`connect`/`pool` from ./db.ts"), allowTypeImports: true },
  only("@anthropic-ai/sdk", "src/extract.ts", "the one call kind to the Claude API (ADR 0002 D9)"),
  only("node:child_process", "src/fetch.ts and src/convert.ts", "curl GET (R3) and the converters"),
  { name: "node:http", message: "serve HTTP through express (src/server.ts), not node:http" },
  { name: "ajv", message: "validate with zod (one schema library)" },
  { name: "node-fetch", message: "network reads go through src/platforms/http.ts (R7)" },
  { name: "axios", message: "network reads go through src/platforms/http.ts (R7)" },
];
// a module's home lifts only its own entry: every other restriction still holds there
const importsBut = (...names) => ["error", { paths: IMPORTS.filter((p) => !names.includes(p.name)) }];
const FETCH = { name: "fetch", message: "network reads go through src/platforms/http.ts (R7) or src/auth.ts (the auth service)" };

// The auth service (auth/src, its own package): pg only for its pool (auth.mjs), node:http only for its listeners
// (server.mjs, Better Auth's node handler); schema app only through app.sql's functions (app.join …, review M5),
// except mail.mjs, which appends to app.mail_outbox (ADR 0004 § 3.1: the reset mails; role auth's one table grant)
const AUTH_IMPORTS = [
  only("pg", "auth/src/auth.mjs", "use its `pool`"),
  only("node:http", "auth/src/server.mjs", "its two listeners"),
  ...IMPORTS.filter((p) => !["pg", "node:http"].includes(p.name)),
];
const AUTH_APP = APP_SCHEMA.map((r) => ({
  ...r,
  message: "the auth service reaches schema app only through app.sql's functions (SELECT app.join($1, …), …); add one there, granted to role auth",
}));

export default tseslint.config(
  { ignores: ["node_modules/**", "auth/node_modules/**", "auth/spike/**", "panel/dist/**", "data/**", "out/**", "private/**"] },
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": ["error", { allow: ["error", "warn"] }],
      "no-restricted-imports": importsBut(),
      "no-restricted-globals": ["error", FETCH],
      "no-restricted-syntax": ["error", ...URL_CPV, ...CLOCK, ...ESCAPE, ...APP_SCHEMA, ...BK_SCHEMA, ...GRANTS_SCHEMA, ...M4],
    },
  },
  { files: ["src/bk.ts"], rules: { "no-restricted-syntax": ["error", ...URL_CPV, ...CLOCK, ...ESCAPE, ...APP_SCHEMA, ...GRANTS_SCHEMA, ...M4] } },
  { files: ["src/grants/calls.ts"], rules: { "no-restricted-syntax": ["error", ...URL_CPV, ...CLOCK, ...ESCAPE, ...APP_SCHEMA, ...BK_SCHEMA, ...M4] } },
  // the one home of each restricted thing lifts its own entry only
  { files: ["src/db.ts"], rules: { "no-restricted-imports": importsBut("pg"), "@typescript-eslint/no-explicit-any": "off" } },
  { files: ["src/extract.ts"], rules: { "no-restricted-imports": importsBut("@anthropic-ai/sdk") } },
  { files: ["src/fetch.ts", "src/convert.ts"], rules: { "no-restricted-imports": importsBut("node:child_process") } },
  { files: ["src/platforms/http.ts", "src/auth.ts"], rules: { "no-restricted-globals": "off" } },
  {
    files: ["src/cli.ts", "src/server.ts"],
    rules: { "no-console": "off", "no-restricted-syntax": ["error", ...URL_CPV, ...ESCAPE, ...APP_SCHEMA, ...BK_SCHEMA, ...GRANTS_SCHEMA, ...M4] },
  },
  { files: ["src/store.ts", "src/telemetry.ts"], rules: { "no-restricted-syntax": ["error", ...URL_CPV, ...CLOCK, ...ESCAPE, ...BK_SCHEMA, ...GRANTS_SCHEMA, ...M4] } },
  // tools/ run src's modules by hand: the same imports, the network only through src/platforms/http.ts, schema app
  // only through src/store.ts and src/telemetry.ts
  {
    files: ["tools/**/*.ts"],
    rules: {
      "no-restricted-imports": importsBut(),
      "no-restricted-globals": ["error", FETCH],
      "no-restricted-syntax": ["error", ...APP_SCHEMA, ...BK_SCHEMA, ...GRANTS_SCHEMA],
    },
  },
  {
    files: ["auth/src/**/*.mjs"],
    languageOptions: { globals: { console: "readonly", process: "readonly", URL: "readonly", Request: "readonly", Response: "readonly", Headers: "readonly" } },
    rules: {
      "no-restricted-imports": ["error", { paths: AUTH_IMPORTS }],
      "no-restricted-globals": ["error", { ...FETCH, message: "the auth service makes no network call but Better Auth's own (CIMD through its fetchClientMetadataResource)" }],
      "no-restricted-syntax": ["error", ...AUTH_APP],
    },
  },
  { files: ["auth/src/auth.mjs"], rules: { "no-restricted-imports": ["error", { paths: AUTH_IMPORTS.filter((p) => p.name !== "pg") }] } },
  { files: ["auth/src/server.mjs"], rules: { "no-restricted-imports": ["error", { paths: AUTH_IMPORTS.filter((p) => p.name !== "node:http") }] } },
  { files: ["auth/src/mail.mjs"], rules: { "no-restricted-syntax": "off" } },
  {
    files: ["tests/**/*.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off", "@typescript-eslint/no-non-null-assertion": "off" },
  },
);
