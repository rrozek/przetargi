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
    selector: "Literal[value=/\\bapp\\.(profile|feedback|assessment|card_set|report|dossier|bid|recording|deleted_user|invite|tool_call|mail_outbox)\\b/]",
    message: "schema app is read and written only in src/store.ts (per-user data, its lock and tombstone) and src/telemetry.ts (app.tool_call); add a function there",
  },
  {
    selector: "TemplateElement[value.raw=/\\bapp\\.(profile|feedback|assessment|card_set|report|dossier|bid|recording|deleted_user|invite|tool_call|mail_outbox)\\b/]",
    message: "schema app is read and written only in src/store.ts (per-user data, its lock and tombstone) and src/telemetry.ts (app.tool_call); add a function there",
  },
];

// one home per domain concern: the module that may import a package or a node built-in
const only = (name, where, why) => ({ name, message: `${name} only in ${where}: ${why}` });

export default tseslint.config(
  { ignores: ["node_modules/**", "auth/**", "panel/dist/**", "data/**", "out/**", "private/**"] },
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": ["error", { allow: ["error", "warn"] }],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { ...only("pg", "src/db.ts", "take `Queryable`/`connect`/`pool` from ./db.ts"), allowTypeImports: true },
            only("@anthropic-ai/sdk", "src/extract.ts", "the one call kind to the Claude API (ADR 0002 D9)"),
            only("node:child_process", "src/fetch.ts and src/convert.ts", "curl GET (R3) and the converters"),
            { name: "node:http", message: "serve HTTP through express (src/server.ts), not node:http" },
            { name: "ajv", message: "validate with zod (one schema library)" },
            { name: "node-fetch", message: "network reads go through src/platforms/http.ts (R7)" },
            { name: "axios", message: "network reads go through src/platforms/http.ts (R7)" },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        { name: "fetch", message: "network reads go through src/platforms/http.ts (R7) or src/auth.ts (the auth service)" },
      ],
      "no-restricted-syntax": ["error", ...URL_CPV, ...CLOCK, ...ESCAPE, ...APP_SCHEMA],
    },
  },
  // the one home of each restricted thing switches its own rule off
  { files: ["src/db.ts"], rules: { "no-restricted-imports": "off", "@typescript-eslint/no-explicit-any": "off" } },
  { files: ["src/extract.ts", "src/fetch.ts", "src/convert.ts"], rules: { "no-restricted-imports": "off" } },
  { files: ["src/platforms/http.ts", "src/auth.ts"], rules: { "no-restricted-globals": "off" } },
  {
    files: ["src/cli.ts", "src/server.ts"],
    rules: { "no-console": "off", "no-restricted-syntax": ["error", ...URL_CPV, ...ESCAPE, ...APP_SCHEMA] },
  },
  { files: ["src/store.ts", "src/telemetry.ts"], rules: { "no-restricted-syntax": ["error", ...URL_CPV, ...CLOCK, ...ESCAPE] } },
  {
    files: ["tests/**/*.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off", "@typescript-eslint/no-non-null-assertion": "off" },
  },
);
