# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Homebridge plugin exposing AprilAire Healthy Air Wi-Fi dehumidifiers to HomeKit via AprilAire's undocumented cloud API (no local API exists). Tested only against captured payloads, not a live unit.

## Commands

```shell
npm run lint           # oxlint with @cloudflare/oxlint-config (type-aware), --max-warnings=0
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

- `src/aprilaire/` is the cloud layer, with no Homebridge dependency: Cognito SRP auth (`auth.ts`), REST client for `device.aprilaire.io` (`client.ts`), per-location WebSocket live updates on `socket.aprilaire.io` (`socket.ts`), and defensive parsing of untrusted responses into typed state (`parse.ts`, `types.ts`). Errors are classified into `AprilAireAuthError` / `AprilAireRequestError` / `AprilAireRateLimitError`. The cloud layer owns the account's state, so callers only give up or retry: once credentials are rejected, `CognitoAuth` reports it once (`onRejected`) and never contacts Cognito again (retrying can lock the account), and during a rate limit the client refuses requests without sending them and logs the limit once.
- `src/platform.ts` (`AprilAirePlatform`) discovers devices from the account hierarchy, opens one live-update socket per location, routes updates to accessories, and polls as a fallback (every 2 min while a socket is down, every 15 min regardless). A rejected sign-in stops all cloud activity. Accessories are removed only after a device is missing from the device list across multiple reads for 5+ min; a listed device is never removed, and nothing is removed while the list is empty.
- `src/locationFreshness.ts` (`LocationFreshness`, one per location) decides whether shown state is still current: always while live updates are connected, then for a while past the later of the last report and the moment live updates dropped. Past that, HomeKit sees "No Response".
- `src/platformAccessory.ts` (`AprilAireDehumidifierAccessory`) maps the store's `ShownState` to HomeKit characteristics and keeps its own cached context. Cached accessories are marked "No Response" (`markAccessoryUnavailable`) until discovery attaches a handler. Characteristics follow the device's access and what the unit reports (mode, setpoint, filter): a control is added in place as soon as the unit reports it, but only removed at startup, so one partial read cannot drop a control and its automations. After a rejected sign-in every accessory answers "No Response".
- `src/dehumidifierStore.ts` (`DehumidifierStore`) owns one unit's state with no HomeKit dependency: merging partial live updates, and carrying HomeKit writes from request to confirmation. The cloud accepts a write immediately but the unit applies it seconds later, so `write()` shows the value at once, sends writes per field in order, falls back if the cloud refuses, and keeps the value pending until a newer report confirms/refutes it or `PENDING_WRITE_TIMEOUT_MS` expires, asking for a confirming read if none arrives. `src/dehumidifierState.ts` holds what reported values mean (activity, humidity, capabilities).

The platform takes its cloud through `CreateCloud` (client, socket factory, and the auth-rejected callback), and the accessory takes `AccessoryHost` and `DehumidifierApi`, so tests inject fakes from `test/unit/fakeHomebridge.ts` (`FakeClient` models the cloud's account state), using sanitized payloads in `test/unit/fixtures.ts`.
