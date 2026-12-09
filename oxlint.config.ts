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
    'typescript/no-unsafe-type-assertion': 'off',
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
    {
      // The REST client's private request helpers return raw response bodies by design; its public
      // methods pass them to parse.ts and return typed state.
      files: ['src/aprilaire/client.ts'],
      rules: {
        'quality/no-unknown-returns': 'off',
      },
    },
    {
      // Untrusted JSON is a Record<string, unknown> until parse.ts has checked it; test payloads
      // stay loose so tests can send malformed ones.
      files: ['src/aprilaire/parse.ts', 'test/**/*.ts'],
      rules: {
        'quality/no-unsafe-dictionary-type': 'off',
      },
    },
    {
      // Test doubles stand in for Homebridge, HAP and Cognito types they only partly implement, so
      // they are cast through unknown.
      files: ['test/**/*.ts'],
      rules: {
        'quality/no-chained-type-assertions': 'off',
      },
    },
  ],
});
