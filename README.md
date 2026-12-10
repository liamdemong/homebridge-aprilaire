<p align="center">
  <img src="homebridge-aprilaire.png" width="450">  
</p>

# homebridge-aprilaire

A [Homebridge](https://homebridge.io) plugin for AprilAire Wi-Fi dehumidifiers (E-series units such as the E070W, E080W, and E100W) that are set up in the AprilAire Healthy Air app.

> [!NOTE]
> This plugin has so far been tested against captured API payloads, not a live dehumidifier. If you try it, please open an issue with your model and whether sign-in, on/off, and the humidity target work.

## What you get in HomeKit

Each dehumidifier on your account appears as a **Dehumidifier** accessory:

| HomeKit control               | AprilAire setting                                    |
| ----------------------------- | ---------------------------------------------------- |
| Power on/off                  | Dehumidifier mode (`on` / `off`; `auto` shows as on) |
| Humidity target (40–80%)      | Internal humidity setpoint                           |
| Current humidity              | The controlling humidity sensor                      |
| Status (idle / dehumidifying) | Whether the compressor is running                    |
| Filter change indicator       | Filter service reminder                              |

Controls only appear when the AprilAire cloud reports them for your unit:

- A unit set to external or dew-point control does not report a humidity setpoint, so no humidity target is shown.
- A unit that does not report a mode shows its sensors but cannot be turned on or off from HomeKit.
- A unit shared with you without **manage** access is read-only.

## Installation

> [!NOTE]
> This package is not published to npm yet. Once released, you will be able to install it with:

```bash
npm install -g homebridge-aprilaire
```

## Requirements

- Homebridge 1.8 or 2.x, Node.js 22 or later
- A dehumidifier that already works in the AprilAire Healthy Air app
- The email and password you use in the app. Accounts with multi-factor authentication cannot sign in.

## Homebridge Configuration

Add the `AprilAire` platform in your Homebridge `config.json` file.

### Easiest Configuration

For the best experience setting up this plugin, please use [homebridge-config-ui-x](https://www.npmjs.com/package/homebridge-config-ui-x).

### Basic Configuration

You can also add this to the `platforms` section of `config.json`:

```json
{
  "platform": "AprilAire",
  "name": "AprilAire",
  "username": "you@example.com",
  "password": "your-healthy-air-password"
}
```

## Credits

The API routes and payload shapes come from the reverse-engineering work in [pyaprilaire-cloud](https://github.com/rborkow/pyaprilaire-cloud) and [ha-aprilaire-cloud](https://github.com/billda/ha-aprilaire-cloud).

## Disclaimer

AprilAire is a trademark of Research Products Corporation. This unofficial project is not affiliated with or endorsed by AprilAire or Research Products Corporation.
