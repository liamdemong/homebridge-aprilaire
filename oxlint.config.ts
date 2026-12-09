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
    'quality/no-chained-type-assertions': 'off',
    'quality/no-conditional-empty-object-spread': 'off',
    'quality/no-known-value-widening': 'off',
    'quality/no-object-parameters': 'off',
    'quality/no-unknown-returns': 'off',
    'quality/no-unsafe-dictionary-type': 'off',
    'typescript/no-non-null-assertion': 'off',
    'typescript/no-unnecessary-type-assertion': 'off',
    'typescript/no-unsafe-type-assertion': 'off',
    'typescript/use-unknown-in-catch-callback-variable': 'off',
    'unicorn/consistent-function-scoping': 'off',
  },
  overrides: [
    {
      // node:test tracks the promises its suite and test functions return.
      files: ['test/**/*.ts'],
      rules: {
        'typescript/no-floating-promises': [
          'error',
          {
            allowForKnownSafeCalls: [
              { from: 'package', package: 'node:test', name: ['describe', 'it', 'suite', 'test'] },
            ],
          },
        ],
      },
    },
  ],
});
