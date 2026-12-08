# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Homebridge plugin exposing AprilAire Healthy Air Wi-Fi dehumidifiers to HomeKit via AprilAire's undocumented cloud API (no local API exists). Tested only against captured payloads, not a live unit.

## Commands

```shell
npm run lint           # eslint, --max-warnings=0
npm run format:check   # prettier (CI checks this)
npm test               # compiles src + test/unit to dist-test/, runs node --test
npm run build          # tsc to dist/
npm run watch          # build, npm link, run Homebridge with ./test/hbConfig (gitignored; holds real credentials)
```

Run one test file or test (after `npx tsc -p tsconfig.test.json`):

```shell
node --test dist-test/test/unit/parse.test.js
node --test --test-name-pattern="some test name" "dist-test/test/unit/**/*.test.js"
```

Tests are compiled TypeScript run by `node:test` (no ts-node, no Jest). Timers are driven with `mock.timers`. CI runs format check, lint, test, build, and `npm audit --omit=dev` on Node 22/24/26.

## Architecture

ESM (`"type": "module"`, `nodenext`): relative imports must use `.js` extensions.

- `src/aprilaire/` is the cloud layer, with no Homebridge dependency: Cognito SRP auth (`auth.ts`), REST client for `device.aprilaire.io` with rate-limit tracking (`client.ts`), per-location WebSocket live updates on `socket.aprilaire.io` (`socket.ts`), and defensive parsing of untrusted responses into typed state (`parse.ts`, `types.ts`). Errors are classified into `AprilAireAuthError` / `AprilAireRequestError` / `AprilAireRateLimitError`.
- `src/platform.ts` (`AprilAirePlatform`) discovers devices from the account hierarchy, opens one live-update socket per location, routes updates to accessories, and polls as a fallback (every 2 min while a socket is down, every 15 min regardless). Auth failure stops all cloud activity (retrying can lock the account). Accessories are removed only after a device is missing across multiple reads for 5+ min.
- `src/platformAccessory.ts` (`AprilAireDehumidifierAccessory`) maps state to HomeKit characteristics. Cached accessories are marked "No Response" (`markAccessoryUnavailable`) until discovery attaches a handler. Characteristics only appear when the cloud reports the matching capability (mode, setpoint, manage access).
- `src/dehumidifierStore.ts` + `src/dehumidifierState.ts` hold the pure state logic (no HomeKit, timers, or network): merging partial live updates, and reconciling optimistic HomeKit writes. The cloud accepts a write immediately but the unit applies it seconds later, so written values are shown as pending until a newer report confirms/refutes them or `PENDING_WRITE_TIMEOUT_MS` expires.

The platform and accessory take their client/socket factory through narrow interfaces (`PlatformClient`, `OpenLiveUpdates`, `AccessoryHost`, `DehumidifierApi`) so tests inject fakes from `test/unit/fakeHomebridge.ts`, using sanitized payloads in `test/unit/fixtures.ts`.
