# homebridge-aprilaire

A [Homebridge](https://homebridge.io) plugin for AprilAire Wi-Fi dehumidifiers (E-series units such as the E070W, E080W, and E100W) that are set up in the **AprilAire Healthy Air** app.

> [!WARNING]
> This plugin uses the AprilAire Healthy Air cloud API, which is undocumented and not supported by AprilAire. It can change or stop working without notice. This project is not affiliated with AprilAire or Research Products Corporation.

> [!NOTE]
> This plugin has so far been tested against captured API payloads, not a live dehumidifier. If you try it, please open an issue with your model and whether sign-in, on/off, and the humidity target work.

The dehumidifier does not expose a local network API, so the plugin signs in to your AprilAire account and talks to the same cloud service the app uses. It does not support the older AprilAire 8800/6000-series thermostats that use the local socket protocol.

## What you get in HomeKit

Each dehumidifier on your account appears as a **Dehumidifier** accessory:

| HomeKit control | AprilAire setting |
| --- | --- |
| Power on/off | Dehumidifier mode (`on` / `off`; `auto` shows as on) |
| Humidity target (40–80%) | Internal humidity setpoint |
| Current humidity | The controlling humidity sensor |
| Status (idle / dehumidifying) | Whether the compressor is running |
| Filter change indicator | Filter service reminder |

Controls only appear when the AprilAire cloud reports them for your unit:

- A unit set to external or dew-point control does not report a humidity setpoint, so no humidity target is shown.
- A unit that does not report a mode shows its sensors but cannot be turned on or off from HomeKit.
- A unit shared with you without **manage** access is read-only.

Changes from HomeKit show up on the unit about 5 seconds later. The plugin reads state from the cloud every 30 seconds by default.

## Requirements

- Homebridge 1.8 or 2.x, Node.js 22 or later
- A dehumidifier that already works in the AprilAire Healthy Air app
- The email and password you use in the app. Accounts with multi-factor authentication cannot sign in.

## Configuration

Configure the plugin in the Homebridge UI, or add this to the `platforms` section of `config.json`:

```json
{
  "platform": "AprilAire",
  "name": "AprilAire",
  "username": "you@example.com",
  "password": "your-healthy-air-password",
  "pollInterval": 30
}
```

| Option | Required | Description |
| --- | --- | --- |
| `username` | Yes | Healthy Air app email |
| `password` | Yes | Healthy Air app password |
| `pollInterval` | No | Seconds between cloud reads. Default `30`, minimum `15`. |

Your password is stored in Homebridge's `config.json`, like other cloud-based plugins.

## Development

```shell
npm install
npm run lint
npm test
npm run build
```

`npm test` runs unit tests against sanitized API payloads, so no AprilAire account or device is needed.

To run a local Homebridge instance, put your Healthy Air credentials in `test/hbConfig/config.json` (that folder is ignored by git) and run:

```shell
npm run watch
```

This builds the plugin, links it, and starts Homebridge in debug mode with `./test/hbConfig`, restarting on changes to `src`.

### Project layout

- `src/aprilaire/auth.ts` signs in with AWS Cognito (SRP) and refreshes tokens.
- `src/aprilaire/client.ts` calls the `device.aprilaire.io` REST API.
- `src/aprilaire/parse.ts` and `src/aprilaire/types.ts` turn API responses into typed state.
- `src/dehumidifierState.ts` maps that state to HomeKit values and reconciles in-flight writes.
- `src/platform.ts` discovers dehumidifiers and runs the polling loop.
- `src/platformAccessory.ts` exposes each dehumidifier to HomeKit.

## Credits

The API routes and payload shapes come from the reverse-engineering work in [pyaprilaire-cloud](https://github.com/rborkow/pyaprilaire-cloud) and [ha-aprilaire-cloud](https://github.com/billda/ha-aprilaire-cloud).
