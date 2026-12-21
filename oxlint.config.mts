import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), 'sdk/go/**', 'sdk/cpp/**', 'sdk/csharp/**', 'sdk/python/**', '.claude/**'],
  // Rules from the preset that are deliberately off, each with the reason.
  rules: {
    'curly': 'off', // one-line `if (x) return y;` is the house style throughout
    'typescript/no-require-imports': 'off', // the project is CommonJS (require) on purpose; no build step
    'no-console': 'off', // the CLI, server and tests print to the console by design
    'eqeqeq': 'off', // `x == null` (null or undefined) is used on purpose; revisit with the null option if wanted
    'unicorn/catch-error-name': 'off', // `e` is the short name used everywhere; renaming adds noise only
    'unicorn/consistent-function-scoping': 'off', // small helpers inside the web panel's IIFE and test mains keep each file self-contained
    'unicorn/prefer-top-level-await': 'off', // CommonJS has no top-level await
    'no-empty': 'off', // empty catch blocks mark best-effort steps (cache, cleanup); review case by case later
    'typescript/use-unknown-in-catch-callback-variable': 'off', // TypeScript-only advice; this is plain JavaScript
    'no-promise-executor-return': 'off', // only flags the `new Promise((r) => server.listen(0, r))` test idiom
    '@nkzw/no-instanceof': 'off', // instanceof picks out our own error classes (BadRequest, AdminError) in the router
    'unicorn/no-useless-spread': 'off', // both copies are needed: they delete from the collection being looped over
  },
});
