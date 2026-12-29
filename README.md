# homebridge-coway-iocare

[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-coway-iocare.json&style=flat)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![npm version](https://img.shields.io/npm/v/homebridge-coway-iocare.svg)](https://www.npmjs.com/package/homebridge-coway-iocare)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Homebridge plugin that brings WiFi-connected **Coway Airmega** air purifiers into
HomeKit — power, fan speed, auto mode, air quality, filter life and the panel light.

**Upgrading from 1.5 or earlier?** Update the plugin and approve Homebridge
once on Coway's sign-in page. Your old password settings cannot be migrated
into a Coway ID session. [Sign in with Coway ID](#sign-in-with-coway-id).

## Device compatibility

The plugin adapts to whatever the device reports rather than assuming one model:
filters, pollutant sensors and the panel light are each published only when the
hardware actually exposes them. That should make it work across the WiFi Airmega
range — but "should" is doing real work in that sentence, so the table below
separates what has been proven from what has only been implemented.

### Verified

| Model | Model code | What was tested |
|---|---|---|
| **Airmega 400S** | `AP-2015E` / `02EUZ` | Discovery, status, fan, power, modes, panel light, filters, air quality, control round-trip — all against real hardware, through Coway's JSON API. |

### Compatible, not verified

Implemented from Coway's protocol and expected to work, but never run against
one. If you own one of these, please report back.

| Model | Expected to work | Caveats |
|---|---|---|
| Airmega 300S / 400 (`AP-1521E`, `AP-1515G`) | Full | Same attribute set and filter layout as the 400S. |
| Airmega 250S (`AP-1719A`, `AP-1720G`) | Full | The panel light uses the inverted convention, which the plugin takes from the model, or detects from the values it sees. Coway's filter endpoint has been unfinished for this model, and the JSON API has no other source of filter life, so filter tiles may not appear. Rapid mode needs `exposeModeSwitches`. |
| Airmega IconS (`AP-1722B`) | Light is approximate | Same inverted convention as the 250S. Its "half off" light state is reported as on, since HomeKit has only a boolean. |
| Airmega AP-1512HHS | Full | Eco mode needs `exposeModeSwitches`. |
| UK / EU models | Untested | Model codes `02FMG` (UK), `02FMF` / `02FWN` (EU). The plugin uses the region Coway reports for your account, but no UK or EU account has tried it. Their third *odor* filter is published automatically when present. |

### Will not work

| Model | Why |
|---|---|
| Non-WiFi Airmega (AP-1512HH, 200M, …) | No network connectivity. There is nothing to talk to. |

### How the adaptation works

- **Filters.** Read from Coway's supplies endpoint. A filter the device never
  reports is simply not published, rather than shown at a reassuring and wrong
  100%, and neither is one Coway marks as not applicable.
- **Pollutants.** On the 400S, 300S (AP-1515G), Mighty S and C-Mighty, Home
  shows the purifier's air quality grade. These models measure relative particle
  levels. Only models reporting concentrations display PM10 or PM2.5 in µg/m³.
- **Odor filter.** Published automatically when the supplies list includes one (an odor, deodorization or carbon filter).
- **Panel light.** Coway uses attribute `0007` under two contradictory
  conventions: on the 400S `2` is on, while on the 250S and IconS it is an enum
  where `0` is on and `2` is off. Readings of `0` and `2` are valid under both
  and cannot be told apart from a reading alone, so the plugin goes by Coway's
  product name, then the model code; an unrecognised model starts on the 400S convention and switches if it
  ever sees a `1` or `3`, which only the enum convention produces.
  `lightConvention` overrides all of it.
- **Modes.** HomeKit's air purifier has only Auto and Manual. Night (Sleep) is
  on the speed slider; Night, Rapid and Eco are always *reported*, and switches
  for them come with `exposeModeSwitches`, which offers only the modes the
  device lists as accepted (falling back to the
  product name, then the model code). An unrecognised model gets all three.
  What the device declared is remembered, so a restart starts from it.

## How it works, and what that costs you

Coway Airmega purifiers expose **no local API**. The unit sits on your LAN but
answers nothing — no mDNS advertisement, no open ports, no HTTP service. Every
command and every status read goes through Coway's IoCare cloud.

Two consequences to weigh before installing:

**Control requires internet.** A LAN-only or internet-isolated Homebridge cannot
reach the purifier at all. If your WAN is down, so is this plugin.

**State comes from Coway's documented JSON API.** Status, air quality and filter
life are read from the endpoints Coway documents for third-party integrations.
Earlier versions parsed the page the IoCare app shows in a webview, which Coway
asks integrations not to do. The plugin still **fails loudly** when Coway answers
with an error code instead of data, because a silent empty state would look
exactly like a purifier that had switched itself off.

## HomeKit services

| Service | Characteristics |
|---|---|
| **Air Purifier** | Active, Current/Target Air Purifier State, Rotation Speed, Lock Physical Controls (except 400S) |
| **Air Quality Sensor** | Air Quality, PM10 Density, PM2.5 Density *(only on models that report it)* |
| **Filter Maintenance** ×2–3 | Filter Life Level and Filter Change Indication. Pre-filter and Max2 on all models; a third odor filter on UK/EU models. Each appears only if the device reports it. |
| **Lightbulb** | The panel light — optional, disabled by default |
| **Switch** ×1–3 | Night / Rapid / Eco, whichever the model supports — optional, disabled by default. Night is also the slider's lowest step; the switch gives it a name and an automation trigger. |

Each extra tile is named after its function ("Bedroom Pre-Filter"), and a name
you change in the Home app is kept. A purifier Coway reports as offline shows No Response
rather than its last known state.

### Mapping notes

Coway's hardware and HomeKit's model do not line up exactly. Where they diverge:

- **Fan speed.** The slider follows the 400S panel's airflow ladder and snaps
  to four steps: **25% Sleep**, 50% Low, 75% Medium, 100% High. Coway treats
  Sleep as a mode rather than a fan level, so the lowest step selects it and any
  higher step leaves it. Scenes saved before v1.4 still work: their 33% and 67%
  arrive as Low and Medium. Dragging the slider sends one command once it
  settles, rather than one per step. Dragging to 0 powers the unit off. Setting any other speed on a
  unit that is off powers it on first — Coway silently ignores a fan command
  sent to a powered-off purifier, which otherwise makes the slider look broken.
  Selecting a mode behaves the same way.
- **Modes.** HomeKit's `TargetAirPurifierState` offers only AUTO and MANUAL.
  Coway's *auto* and *eco* both report as AUTO; *night* and *rapid* report as
  MANUAL. Choosing Manual while asleep keeps Sleep. `exposeModeSwitches` adds a
  named switch per mode, useful as an automation trigger: turning the Night
  switch off steps up to Low, and turning Rapid or Eco off returns to Auto,
  since Coway has no command to leave a mode.
- **Quiet and Eco.** Auto can run quietly at 25% without activating the Night
  switch. Choosing Manual from Quiet selects Low. On the 400S and 300S, Eco is
  automatic and appears as powered on and idle with the fan at 0%.
- **Physical-controls lock.** The 400S does not support button lock. Upgrading
  removes any cached lock and particle density characteristics for this model.
- **Air quality.** Coway grades 1–4 map to HomeKit levels 1, 3, 4 and 5. A missing
  or zero grade appears as Unknown.
- **Filter life.** Home shows the percentage remaining and requests a change
  below 10%.

## Installation

Search for **Coway Airmega** in the Homebridge UI plugin browser, or:

```bash
npm install -g homebridge-coway-iocare
```

### Try the beta

When a beta is available, open **Manage Version** for Coway Airmega in the
Homebridge UI and select **beta**. Choose **latest** to return to stable.
For a command-line installation, use `npm install -g homebridge-coway-iocare@beta`
or `npm install -g homebridge-coway-iocare@latest`, then restart Homebridge.

## Sign in with Coway ID

1. Open **Plugins → Coway Airmega → Settings** in Homebridge. Select **Sign in**
   if you don't already see a code.
2. Select **Open Coway ID** or scan the QR code. Sign in at `id.coway.com` if
   asked, enter the code shown in Homebridge, and select **Agree**. If Coway
   says the code has expired, open Coway ID again and re-enter the same code.
   Keep the settings open until you see **Signed in**.
3. Save the settings. This removes the old login fields from the active plugin
   configuration. Restart the bridge if Homebridge asks you to. Existing
   HomeKit accessories keep their identifiers.

Without the UI, use the configuration below and start Homebridge. Open the
Coway link in the bridge log and enter the displayed code. If the code
expires after 10 minutes, restart the bridge to request another one. Remove any old
`username`, `password` and `skipPasswordChange` entries from manual configs.
Keep approval codes and links out of shared logs.

The plugin stores its session and installation ID in
`homebridge-coway-iocare/session.json` under the Homebridge storage directory.
Protect that file and any backups like a password. The plugin refreshes the
session automatically. If Coway requires approval again, open settings and
repeat the sign-in steps. **Sign out** revokes the refresh token and clears
the local session. Use settings to sign back in after an explicit sign-out.

## Configuration

Configurable through the Homebridge UI, or by hand:

```json
{
  "platforms": [
    {
      "platform": "CowayAirmega",
      "name": "Coway Airmega",
      "exposeLight": false
    }
  ]
}
```

| Option | Type | Default | Notes |
|---|---|---|---|
| `exposeLight` | boolean | `false` | Expose the panel light as a HomeKit bulb. |
| `exposeModeSwitches` | boolean | `false` | Expose the model's Night / Rapid / Eco modes as switches, which HomeKit cannot otherwise reach. |
| `lightConvention` | `auto` \| `onOff` \| `mode` | `auto` | Panel-light encoding. `auto` follows the model; only change it if the light behaves backwards. |

Purifiers are discovered automatically across every "place" on the account.

## Account requirements and limits

- **Add your purifier to IoCare+ first.** Sign in with the same Coway account.
- **Coway is retiring password login.** Legacy sign-ins stop December 23, 2026
  at 15:00 UTC. Existing legacy sessions stop refreshing December 30 at
  15:00 UTC. Earlier plugin versions lose their sessions on restart.
- **The plugin waits at least 60 seconds between polls.** It checks connectivity
  first and skips other reads while offline. Filter life is checked at most
  once every 10 minutes.
- **Commands are asynchronous.** Home shows accepted changes immediately, then
  follows the reported state. If two subsequent online polls cannot confirm a
  command, Homebridge logs a warning. The plugin does not resend it.

## Troubleshooting

**The accessory does not appear in HomeKit.** Check which bridge it landed on.
If your other plugins run as child bridges, this one goes onto the *main*
Homebridge bridge, which you may not have paired. Either pair the main bridge or
give this platform its own `_bridge` block.

**`Poll failed … (3 in a row)`.** Coway has been unreachable for three polls.
The plugin keeps polling, repeats the warning every 30 failures, and logs when
Coway is reachable again. Startup discovery likewise retries with a growing
delay, so a Coway outage at boot does not need a restart.

**`Coway answered F… (…) for /api/v1/…`.** Coway returned an error code instead
of data. A one-off is usually transient and the next poll recovers. If it
repeats, open an issue and include the code and path from the log.

**Filters immediately show "change filter".** That is usually accurate. Coway
reports filter life directly; if you have already replaced them, reset the
counter in the IoCare app.

**Coway says "The code has expired or the access is invalid".** Coway's page
also shows this when the browser is missing a security cookie, even if the code
is still valid. Open the Coway link again and re-enter the code. Codes last 10
minutes.

**The purifier shows No Response after updating.** Homebridge is not signed in
to Coway yet. [Sign in with Coway ID](#sign-in-with-coway-id).

**Signed in but seeing HTTP 401?** The plugin refreshes the access token and
retries once. If device reads still fail, check for a Coway service issue.
A successful sign-in alone does not confirm access to device data. Never
post tokens, device identifiers or verification links in a bug report.

## Development

```bash
npm install
npm test           # unit tests
npm run lint
npm run build
```

`src/purifierState.ts` holds the pure decoding and HomeKit mapping, and
`src/models.ts` the per-model capabilities. The client, platform and accessory
tests stub `fetch` and drive HAP-NodeJS directly, so login, retry, discovery and
command behaviour are covered without a Coway account.

## Releasing

Every release needs notes. Add a section to `CHANGELOG.md` headed
`## vX.Y.Z — Short title`, commit it, then run `npm version patch` (or `minor`,
`major`) and `git push --follow-tags`. `npm version` refuses to tag a version
without its section, and the release workflow checks again before publishing:
the section becomes the GitHub release that the Homebridge UI shows. If
`npm version` stops for missing notes, run
`git checkout package.json package-lock.json`, add the section, and retry.

### Publishing a beta

Add and commit release notes for the exact next tag before each version bump.
For example, starting from 1.5.0, run `npm version preminor --preid beta`
for `v1.6.0-beta.0`, then `npm version prerelease` for each subsequent beta.
Push each release with `git push --follow-tags`. The workflow publishes numbered
betas under npm's `beta` tag and marks them as prereleases on GitHub.

To graduate the last beta, add and commit the stable notes, run
`npm version 1.6.0` for this example, and push with `git push --follow-tags`.
Stable releases update `latest`. Other prerelease formats stop before publication.

## Credit

Earlier releases drew on [RobertD502/cowayaio](https://github.com/RobertD502/cowayaio)
for the legacy IoCare authentication and control protocol. The plugin now
uses Coway ID device authorization and the documented IoCare+ device API.

Not affiliated with or endorsed by Coway.

## License

[Apache-2.0](LICENSE)
