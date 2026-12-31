# Changelog

Each release is described here first; `npm version` and the release workflow refuse to release a version without its section. Releases before v1.3.0: see the [GitHub releases](https://github.com/sunnierseattle/homebridge-coway-iocare/releases).

## v1.6.1 — Approve Coway ID without typing the code

If you are updating from 1.5.0 or earlier, read the v1.6.0 notes below first:
you must approve Homebridge once on Coway's website. If you are already signed
in, you stay signed in.

### Changed

- **The Coway ID link and QR code now fill in the code for you.** Check that it
  matches the one in Homebridge, then select **Agree**. Version 1.6.0 asked you
  to type it because Coway's page rejected the filled-in link in some browsers.
  Coway has since fixed that.
- **A plain link is still there as a fallback**, in the settings and the
  Homebridge log, if you need to type the code yourself.

## v1.6.0 — Sign in with Coway ID

**Update before December 30, 2026, 15:00 UTC (7 AM Pacific).** Coway is retiring
password sign-in, and version 1.5.0 and earlier stop working then.

**Action required after updating.** Restart Homebridge, open **Coway Airmega →
Settings** and approve Homebridge once on Coway's website: open the link or scan
the QR code, enter the code shown and select **Agree**. Without the settings UI,
use the link and code in the Homebridge log. Codes last 10 minutes; keep them
private. Until you sign in, Home shows No Response. Keep your existing
accessories paired.

If Coway says "The code has expired or the access is invalid", open the link
again and re-enter the same code.

**Tested on an Airmega 400S** in North America, including in Apple Home: status
readings, power, fan speeds, Auto and the panel light. Other models and regions
have not been tested with this version, so please report how yours behaves.

If you used a 1.6.0 beta, there are no functional changes since beta.3.

### Changed

- **Coway ID replaces password sign-in.** Sign-in survives restarts, and signing
  out in settings revokes the session. The plugin no longer submits your
  password. Save settings to remove old credentials from the active
  configuration, or remove them manually.
- **Purifiers are polled once a minute**, following Coway's guidance. The old
  polling interval setting is ignored.
- **Unconfirmed commands are reported.** Coway accepts a command before the
  purifier acts on it. If two later status readings do not show the change,
  Homebridge logs a warning. The plugin does not resend the command.
- **Commands use your account's own Coway region**, with nothing to configure.
  Earlier versions always sent North America's.

### Fixed

- **Offline purifiers show No Response in Home.** Coway can take a few minutes
  to report that a purifier has gone offline.
- **Auto running quietly no longer looks like Night mode.** It shows as Auto at
  25%. Switching to Manual from there selects Low.
- **Eco on the 400S and 300S shows as Auto, on and idle at 0%.** These models
  enter Eco on their own, so Home offers no Eco switch for them.

### Removed

- **Particle densities on models with a relative sensor** (400S, 300S AP-1515G,
  Mighty S and C-Mighty). Their readings are not µg/m³. Home shows the air
  quality grade instead.
- **The physical-controls lock on the 400S**, which does not support it.

## v1.6.0-beta.3 — More reliable Coway ID sign-in

If you are updating from 1.5.0, read the v1.6.0-beta.1 notes below first: you
must approve Homebridge once on Coway's website.

### Fixed

- **Approving Homebridge no longer fails with "The code has expired or the
  access is invalid" when your browser is already signed in to Coway.** The link
  and QR code now open Coway's page without the code, and you type it in. If you
  still see that message, open the link again and re-enter the same code.
- **Home shows No Response until you sign in.** After updating, the purifier
  used to show its last saved state, and its controls did nothing.

## v1.6.0-beta.2 — Region support for Coway ID

If you are updating from 1.5.0, read the v1.6.0-beta.1 notes below first: you
must approve Homebridge once on Coway's website.

### Fixed

- **Accounts in Europe and the UK now send their own region code.** The plugin
  reads it from your Coway account, so there is nothing to configure. Earlier
  versions always sent North America's. This has not been tested on an account
  outside North America, so please report how it works for you.
- **Commands contain only the fields Coway documents.**

## v1.6.0-beta.1 — Sign in with Coway ID

**Action required after updating.** Open **Coway Airmega → Settings** in
Homebridge and approve it once on Coway's website using the link or QR code.
Without the settings UI, follow the link and code in the Homebridge log. Keep
codes and links private.

**Tested on an Airmega 400S** with Coway ID sign-in: status readings, power,
fan speeds, Auto, Night and the panel light. Other models have not been tested
with this version. Turning the 400S on also turns its panel light on.

### Changed

- **Coway ID replaces password sign-in.** Sign-in survives restarts, and signing
  out in settings revokes the session. The plugin no longer submits your
  password. Save settings to remove old credentials from the active
  configuration, or remove them manually.
- **Purifiers are polled once a minute**, following Coway's guidance. The old
  polling interval setting is ignored.
- **Unconfirmed commands are reported.** Coway accepts a command before the
  purifier acts on it. If two later status readings do not show the change,
  Homebridge logs a warning. The plugin does not resend the command.

### Fixed

- **Offline purifiers are detected with Coway's connection check**, made before
  every status reading, and show No Response in Home. Coway can take a few
  minutes to report that a purifier has gone offline.
- **Auto running quietly no longer looks like Night mode.** It shows as Auto at
  25%. Switching to Manual from there selects Low.
- **Eco on the 400S and 300S shows as Auto, on and idle at 0%.** These models
  enter Eco on their own, so Home offers no Eco switch for them.

### Removed

- **Particle densities on models with a relative sensor** (400S, 300S AP-1515G,
  Mighty S and C-Mighty). Their readings are not µg/m³. Home shows the air
  quality grade instead.
- **The physical-controls lock on the 400S**, which does not support it.

## v1.5.0 — Coway's official device API

### Changed

- **Purifier state now comes from Coway's documented JSON API.** Power, mode, fan speed, panel light, air quality and filter life are read from the endpoints Coway documents for third-party integrations, instead of from the page the IoCare app shows in a webview. Coway has asked integrations to stop reading that page, and it stops working when Coway retires its old sign-in (targeted for Q1 2027). Each poll is also much smaller: a few short JSON replies instead of a ~400 KB page.
- **Rejected commands are reported.** Coway now answers commands with a status code, and a rejection is logged as an error instead of being treated as success.
- **Device discovery sends your real time zone** to Coway, as its guide asks.

### Removed

- **The firmware version is no longer updated** in the accessory details. Coway's API does not report it. The value already shown stays.
- **A filter reset on the unit now takes up to 10 minutes to show** in Home. The webview carried filter readings on every poll; the API has them only in the filter list, which is read every 10 minutes (previously every 30, with early refreshes).
- **Airmega 250S: filter life may disappear.** The webview was this model's only source of filter life. If your 250S shows filter tiles today, please open an issue after updating.


## v1.4.1 — Fix purifier stuck on No Response

### Fixed

- **The purifier no longer gets stuck on No Response while the IoCare+ app still works.** A sign-in or token-refresh request to Coway that never got an answer could stall the plugin indefinitely: it stopped polling, commands from Home timed out, and nothing was logged. Sign-in requests now time out after 15 seconds like every other Coway request, so a stall shows up as a failed poll in the log and the next poll retries.

If your purifier is stuck on No Response now, restart Homebridge after updating.


## v1.4.0 — Sleep on the speed slider

### Sleep is now on the speed slider

The fan slider follows the Airmega panel's airflow ladder and has four steps:

| Slider | Purifier |
|---|---|
| 25% | **Sleep** |
| 50% | Low |
| 75% | Medium |
| 100% | High |

Previously Sleep showed as 33%, the same as Low, and could not be selected from the slider.

- **Your existing scenes keep working.** Scenes saved at 33% or 67% still set Low and Medium.
- Choosing **Manual** while the purifier is asleep keeps it in Sleep.
- With `exposeModeSwitches` on, turning the **Night Mode** switch off now steps up to Low instead of switching to Auto.

### Also in this release

- A pre-filter or Max2 reset on the unit now shows in Home within one poll, instead of up to 30 minutes later.

Verified end to end on an Airmega 400S in Homebridge 2.4.0.


## v1.3.1 — Package metadata for Homebridge verification

No change in behaviour. This release updates package metadata for the Homebridge verification checks:

- `package.json` declares the `supports-hap` keyword (HomeKit accessories).
- `config.schema.json` lists its required fields (name, username, password) in standard JSON Schema form.


## v1.3.0 — Reliability: sign-in, outages and offline handling

A reliability release: the plugin now rides out Coway outages, expired sessions and password prompts without needing a restart, and protects your account from Coway's login lockout.

### Account and sign-in

- **Coway's 60-day password-change prompt is deferred automatically,** the way the IoCare+ app's "change next time" does, and a reminder is logged. Set `skipPasswordChange` to `false` to have the plugin stop and report it instead.
- **No more retrying a rejected login.** After a wrong password or a password-change demand the plugin stops and logs why, rather than retrying every poll. Repeated failed logins trigger Coway's 24-hour lockout, which also locks the IoCare+ app.
- **Expired sessions recover by themselves:** if Coway rejects a token early, the plugin refreshes it and retries once.
- The config screen accepts a phone number as the sign-in ID.

### Staying connected

- **Startup retries:** if Coway is unreachable when Homebridge starts, discovery retries with a growing delay (up to 15 minutes) instead of leaving the purifier unresponsive until a restart.
- Requests time out after 15 seconds and retry server errors and dropped connections.
- **You'll see problems in the log:** a warning after 3 failed polls in a row (repeated every 30), and a note when Coway is reachable again. These were previously debug-only.
- **A purifier that's offline** (unplugged or off WiFi) shows **No Response** instead of its last known state.

### In the Home app

- **Fan speed 3 shows as 100%** (it showed 99%).
- **Filter change alerts start below 10%** life left, instead of only at 0%.
- **Extra tiles have their own names** ("Airmega 400S Pre-Filter", "… Air Quality", "… Light") instead of all reading as the purifier's name, and a name you change in Home is kept.
- The purifier's **firmware version** appears in its accessory details.
- **Dragging the speed slider** sends one command when you let go, not one per step, and the tile no longer flips back briefly after a change.

### Model support

- **Mode switches and the panel-light encoding come from the purifier itself,** using the list of settings it reports as supported, then Coway's product name, then the model code. New model codes work without a plugin update.
- The **250S and IconS panel light** is no longer inverted by default.
- **Mode switches** (`exposeModeSwitches`) only appear for modes your model supports.
- `lightConvention` defaults to **Automatic**. An explicit `onOff` or `mode` still wins.

Verified end to end on an Airmega 400S in Homebridge 2.4.0. The password-change deferral follows the same form submission as cowayaio and homebridge-airmega-iocare, but it hasn't been triggered on a live account yet.

