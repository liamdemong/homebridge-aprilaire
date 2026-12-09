import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [...cloudflare.ignorePatterns, 'dist/**', 'dist-test/**'],
  rules: {
    // Carried over from the ESLint config.
    eqeqeq: ['error', 'smart'],
    'typescript/dot-notation': 'error',
    'no-use-before-define': ['error', { classes: false, enums: false }],
    'no-unused-vars': [
      'error',
      {
        args: 'none',
        caughtErrors: 'none',
        fix: { imports: 'safe-fix', variables: 'off' },
        varsIgnorePattern: '^_',
      },
    ],

    // Temporarily off while migrating to @cloudflare/oxlint-config.
    'eslint/no-promise-executor-return': 'off',
    'import/consistent-type-specifier-style': 'off',
    'quality/no-chained-type-assertions': 'off',
    'quality/no-conditional-empty-object-spread': 'off',
    'quality/no-known-value-widening': 'off',
    'quality/no-object-parameters': 'off',
    'quality/no-unknown-returns': 'off',
    'quality/no-unsafe-dictionary-type': 'off',
    'typescript/array-type': 'off',
    'typescript/no-floating-promises': 'off',
    'typescript/no-non-null-assertion': 'off',
    'typescript/no-unnecessary-type-assertion': 'off',
    'typescript/no-unsafe-type-assertion': 'off',
    'typescript/use-unknown-in-catch-callback-variable': 'off',
    'unicorn/catch-error-name': 'off',
    'unicorn/consistent-function-scoping': 'off',
    'unicorn/numeric-separators-style': 'off',
  },
  overrides: [
    {
      // Temporarily off: the inherited TypeScript override re-enables it.
      files: ['**/*.ts'],
      rules: { 'typescript/no-floating-promises': 'off' },
    },
  ],
});
