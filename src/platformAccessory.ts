import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { CowayClient, PurifierDevice } from './cowayClient.js';
import { is400S, profileFor, usesRelativeSensor } from './models.js';
import { CowayAuthError, DeviceAccessError, DeviceOfflineError } from './errors.js';
import type { CowayPlatform } from './platform.js';
import {
  commandMatches, commandsFor, currentActivity, detectLightConvention, isLightOn, lightCommand, speedStep, toAirQuality, toRotationSpeed,
  type Command, type DeviceCapabilities, type LightConvention, type PurifierState,
} from './purifierState.js';
import { Attr, Mode } from './settings.js';

const FAILURES_BEFORE_WARNING = 3;
const FILTER_CHANGE_BELOW_PCT = 10;
/** Dragging the Home slider fires a write per step; wait for it to settle. */
const SPEED_SETTLE_MS = 250;

interface PendingSpeed {
  percent: number;
  timer?: NodeJS.Timeout;
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
}
/** Once warned, repeat at this many consecutive failures (about every 30 minutes at 60s). */
const WARNING_REPEAT_EVERY = 30;

/** The optional mode switches, and the attribute value each selects. */
const MODE_SWITCHES = [
  { key: 'night', label: 'Night Mode', value: Mode.NIGHT, flag: 'nightMode' },
  { key: 'rapid', label: 'Rapid Mode', value: Mode.RAPID, flag: 'rapidMode' },
  { key: 'eco', label: 'Eco Mode', value: Mode.ECO, flag: 'ecoMode' },
] as const;

/**
 * Make a cached accessory answer No Response. Covers only characteristics whose
 * handlers AirmegaAccessory replaces, so nothing stays blocked after sign-in.
 */
export function showNoResponse(platform: CowayPlatform, accessory: PlatformAccessory): void {
  const { Service, Characteristic: C } = platform;
  const { HapStatusError, HAPStatus } = platform.api.hap;
  const fail = () => {
    throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  };
  const controls = new Map([
    [Service.AirPurifier.UUID, [C.Active, C.TargetAirPurifierState, C.RotationSpeed, C.LockPhysicalControls]],
    [Service.Switch.UUID, [C.On]],
    ...(platform.config.exposeLight ? [[Service.Lightbulb.UUID, [C.On]] as const] : []),
  ]);
  const sensors = new Map([
    [Service.AirPurifier.UUID, [C.CurrentAirPurifierState]],
    [Service.AirQualitySensor.UUID, [C.AirQuality]],
  ]);
  for (const service of accessory.services) {
    for (const type of controls.get(service.UUID) ?? []) {
      if (service.testCharacteristic(type)) {
        service.getCharacteristic(type).onGet(fail).onSet(fail);
      }
    }
    for (const type of sensors.get(service.UUID) ?? []) {
      if (service.testCharacteristic(type)) {
        service.getCharacteristic(type).onGet(fail);
      }
    }
    if (service.UUID === Service.AirPurifier.UUID) {
      service.updateCharacteristic(C.Active, new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE));
    }
  }
}

/**
 * One Airmega, exposed as an air purifier plus its air-quality sensor, whatever
 * filters the model actually reports, and optionally the panel light and the
 * modes HomeKit has no vocabulary for.
 *
 * Services that depend on hardware the model may not have are created lazily,
 * on the first poll that proves the capability exists. Publishing them eagerly
 * would show a filter permanently at 100% on a model that reports none — a
 * reassuring, wrong reading being worse than an absent one.
 */
export class AirmegaAccessory {
  private readonly purifier: Service;
  private readonly airQuality: Service;
  private light?: Service;
  private readonly modeSwitches = new Map<string, Service>();

  private state?: PurifierState;
  private disconnected = false;
  private lightConvention: LightConvention;
  /** Consecutive failed polls, so a run of them is reported once, not every minute. */
  private failures = 0;
  private pendingSpeed?: PendingSpeed;
  /** Bumped by every command, so a poll that straddles one can be recognised as stale. */
  private commandEpoch = 0;
  private readonly lastAccepted = new Map<string, number>();
  private readonly pending = new Map<string, Command & { misses: number }>();

  constructor(
    private readonly platform: CowayPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly client: CowayClient,
    private readonly device: PurifierDevice,
  ) {
    const { Service, Characteristic } = platform;
    this.lightConvention = 'onOff';

    this.accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Coway')
      .setCharacteristic(Characteristic.Model, device.productModel)
      .setCharacteristic(Characteristic.SerialNumber, device.deviceSerial);

    this.purifier = this.accessory.getService(Service.AirPurifier)
      ?? this.accessory.addService(Service.AirPurifier, device.nickname);
    // Home shows the primary service's controls first and names the tile after it.
    this.purifier.setPrimaryService(true);

    this.purifier.getCharacteristic(Characteristic.Active)
      .onGet(() => this.read((s) => (s.isOn ? 1 : 0), 0))
      .onSet((v) => this.send(Attr.POWER, v ? '1' : '0'));

    this.purifier.getCharacteristic(Characteristic.CurrentAirPurifierState)
      .onGet(() => this.read(currentActivity, 0));

    this.purifier.getCharacteristic(Characteristic.TargetAirPurifierState)
      .onGet(() => this.read((s) => (s.autoMode ? 1 : 0), 1))
      .onSet((v) => {
        const isOn = this.state?.isOn ?? false;
        return v === 1
          ? this.sendAll(commandsFor.mode(isOn, Mode.AUTO))
          // Leaving auto has no direct command; selecting a speed is what puts
          // the unit into manual, so re-assert the current step (Sleep stays
          // Sleep). With no step to keep, use Low: step 0 would mean power off.
          : this.sendAll(commandsFor.speed(isOn, toRotationSpeed(this.manualStep())));
      });

    this.purifier.getCharacteristic(Characteristic.RotationSpeed)
      .setProps({ minStep: 25 }) // Sleep, Low, Medium, High
      .onGet(() => this.read((s) => toRotationSpeed(speedStep(s)), 0))
      .onSet((v) => this.setSpeed(Number(v)));

    const lock = Characteristic.LockPhysicalControls;
    if (is400S(device)) {
      delete this.accessory.context.buttonLock;
      if (this.purifier.testCharacteristic(lock)) {
        this.purifier.removeCharacteristic(this.purifier.getCharacteristic(lock));
      }
    } else {
      this.purifier.getCharacteristic(lock)
        .onGet(() => this.read((s) => (s.buttonLock ? 1 : 0), this.accessory.context.buttonLock ? 1 : 0))
        .onSet((v) => this.send(Attr.LOCK, v ? '1' : '0'));
    }

    this.airQuality = this.accessory.getService(Service.AirQualitySensor)
      ?? this.accessory.addService(Service.AirQualitySensor, `${device.nickname} Air Quality`);
    if (usesRelativeSensor(device)) {
      for (const density of [Characteristic.PM10Density, Characteristic.PM2_5Density]) {
        if (this.airQuality.testCharacteristic(density)) {
          this.airQuality.removeCharacteristic(this.airQuality.getCharacteristic(density));
        }
      }
    }
    this.nameService(this.airQuality, `${device.nickname} Air Quality`);
    this.airQuality.getCharacteristic(Characteristic.AirQuality)
      .onGet(() => this.read((s) => toAirQuality(s.aqGrade), 0));

    if (platform.config.exposeLight) {
      this.light = this.accessory.getService(Service.Lightbulb)
        ?? this.accessory.addService(Service.Lightbulb, `${device.nickname} Light`);
      this.nameService(this.light, `${device.nickname} Light`);
      this.light.getCharacteristic(Characteristic.On)
        .onGet(() => this.read((s) => isLightOn(s.lightRaw, this.lightConvention), false))
        .onSet((v) => this.send(Attr.LIGHT, lightCommand(Boolean(v), this.lightConvention)));
    }

    this.applyCapabilities();
  }

  /**
   * Settle which mode switches to offer and how the light is encoded. The
   * device's own declaration wins, then Coway's product name, then the model
   * code; with none of them, every switch is offered and the light starts on the
   * common convention. An explicit lightConvention setting overrides all of it.
   */
  private applyCapabilities(): void {
    const { Service, Characteristic } = this.platform;
    const reported = (this.accessory.context.capabilities ?? {}) as DeviceCapabilities;
    const profile = profileFor(this.device.productModel, reported.productName);

    const configured = this.platform.config.lightConvention;
    this.lightConvention = configured === 'onOff' || configured === 'mode'
      ? configured
      : reported.light ?? profile?.light ?? 'onOff';

    const supported = is400S(this.device) || profile?.name === 'Airmega 300S'
      ? ['night'] : reported.modes ?? profile?.modes;
    // A switch for a mode the device lacks is rejected by Coway and sits at No
    // Response, so offer only its own.
    const offered = this.platform.config.exposeModeSwitches
      ? MODE_SWITCHES.filter((m) => !supported || supported.includes(m.key))
      : [];
    for (const svc of this.accessory.services.filter((sv) => sv.UUID === Service.Switch.UUID)) {
      if (!offered.some((m) => m.key === svc.subtype)) {
        this.accessory.removeService(svc);
      }
    }
    this.modeSwitches.clear();
    for (const m of offered) {
      const svc = this.accessory.getServiceById(Service.Switch, m.key)
        ?? this.accessory.addService(Service.Switch, `${this.device.nickname} ${m.label}`, m.key);
      this.nameService(svc, `${this.device.nickname} ${m.label}`);
      svc.getCharacteristic(Characteristic.On)
        .onGet(() => this.read((st) => st.isOn && Boolean(st[m.flag]), false))
        .onSet((v) => this.sendAll(v
          ? commandsFor.mode(this.state?.isOn ?? false, m.value)
          // A mode has no "off" command. Leaving Sleep steps up to Low, as the
          // next rung of the panel's airflow ladder; other modes fall back to auto.
          : m.key === 'night'
            ? commandsFor.speed(this.state?.isOn ?? false, toRotationSpeed(2))
            : commandsFor.mode(this.state?.isOn ?? false, Mode.AUTO)));
      this.modeSwitches.set(m.key, svc);
    }
  }

  private describeModes(): string {
    const modes = (this.accessory.context.capabilities as DeviceCapabilities | undefined)?.modes;
    return modes?.length ? `modes ${modes.join(', ')}` : 'no extra modes';
  }

  /** Create a filter service only once the device has proven it has that filter. */
  private filterService(label: string, subtype: string): Service {
    const { Service } = this.platform;
    const name = `${this.device.nickname} ${label}`;
    const svc = this.accessory.getServiceById(Service.FilterMaintenance, subtype)
      ?? this.accessory.addService(Service.FilterMaintenance, name, subtype);
    this.nameService(svc, name);
    return svc;
  }

  /**
   * Since iOS 16, Home labels a secondary service by ConfiguredName and falls back
   * to the accessory's name, so every sub-tile read "Bedroom". Set it once, so a
   * name the user later changes in Home survives restarts.
   */
  private nameService(svc: Service, name: string): void {
    const { ConfiguredName } = this.platform.Characteristic;
    // Not in these services' optional lists, so declare it, or HAP warns per tile.
    if (!svc.testCharacteristic(ConfiguredName)) {
      svc.addOptionalCharacteristic(ConfiguredName);
    }
    const configured = svc.getCharacteristic(ConfiguredName);
    if (!configured.value) {
      configured.updateValue(name);
    }
  }

  disconnect(): void {
    if (!this.disconnected) {
      this.disconnected = true;
      this.purifier.updateCharacteristic(this.platform.Characteristic.Active, this.noResponse());
    }
  }

  private read<T extends CharacteristicValue>(pick: (s: PurifierState) => T, fallback: T): T {
    if (this.disconnected || this.state?.online === false) {
      // The cloud still answers with the purifier's last state; showing it as
      // live would hide that the unit is unplugged or off WiFi.
      throw this.noResponse();
    }
    return this.state ? pick(this.state) : fallback;
  }

  private noResponse() {
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  /**
   * Coalesce a burst of slider writes into one command for the final position.
   * Every write in the burst resolves, or fails, with that command, so HomeKit
   * still learns when Coway is unreachable.
   */
  private setSpeed(percent: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const pending = this.pendingSpeed ??= { percent, waiters: [] };
      pending.percent = percent;
      pending.waiters.push({ resolve, reject });
      clearTimeout(pending.timer);
      pending.timer = setTimeout(() => void this.flushSpeed(), SPEED_SETTLE_MS);
    });
  }

  private async flushSpeed(): Promise<void> {
    const pending = this.pendingSpeed;
    this.pendingSpeed = undefined;
    if (!pending) {
      return;
    }
    try {
      await this.sendAll(commandsFor.speed(this.state?.isOn ?? false, pending.percent));
      pending.waiters.forEach((w) => w.resolve());
    } catch (err) {
      pending.waiters.forEach((w) => w.reject(err));
    }
  }

  /** A later power-off or mode change supersedes a speed still settling. */
  private cancelPendingSpeed(): void {
    const pending = this.pendingSpeed;
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pendingSpeed = undefined;
    pending.waiters.forEach((w) => w.resolve());
  }

  /** Apply commands in order; Coway accepts only one attribute per call. */
  private async sendAll(commands: Command[]): Promise<void> {
    for (const c of commands) {
      await this.send(c.attribute, c.value);
    }
  }

  private async send(attribute: string, value: string): Promise<void> {
    if ((attribute === Attr.POWER && value === '0') || attribute === Attr.MODE) {
      this.cancelPendingSpeed();
    }
    if (this.disconnected || this.state?.online === false) {
      throw this.noResponse();
    }
    const epoch = ++this.commandEpoch;
    try {
      await this.client.control(this.device, attribute, value);
    } catch (err) {
      if (err instanceof DeviceOfflineError) {
        this.disconnect();
      }
      // A plain error reaches HAP-NodeJS as an "unhandled error" with a stack
      // trace; a HapStatusError shows the tile as No Response without one.
      this.platform.log.error(`${this.device.nickname}: command failed: ${(err as Error).message}`);
      const { HapStatusError, HAPStatus } = this.platform.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    // A poll started while the POST was in flight may still contain old data.
    this.commandEpoch++;
    // Speed and mode override each other. Independent light and power requests
    // can complete in either order, even after a newer request was confirmed.
    const key = attribute === Attr.FAN_SPEED ? Attr.MODE : attribute;
    if ((this.lastAccepted.get(key) ?? 0) > epoch) {
      return;
    }
    this.lastAccepted.set(key, epoch);
    if (attribute === Attr.POWER && value === '0' && (this.lastAccepted.get(Attr.MODE) ?? 0) < epoch) {
      this.lastAccepted.set(Attr.MODE, epoch);
      this.pending.delete(Attr.MODE);
    }
    this.pending.set(key, { attribute, value, misses: 0 });
    if (!this.state) {
      return;
    }
    // Coway's status page lags a command, so update optimistically and let the
    // next poll correct us if it disagrees.
    if (attribute === Attr.POWER) {
      this.state.isOn = value === '1';
    }
    if (attribute === Attr.FAN_SPEED) {
      this.state.fanSpeed = Number(value);
      this.state.manualMode = true;
      // A speed command takes the unit out of whichever mode it was in.
      this.state.autoMode = false;
      this.state.nightMode = false;
      this.state.rapidMode = false;
      this.state.ecoMode = false;
    }
    if (attribute === Attr.LIGHT) {
      this.state.lightRaw = Number(value);
    }
    if (attribute === Attr.LOCK) {
      this.state.buttonLock = value === '1';
      // Kept on the cached accessory for models that never report the lock.
      this.accessory.context.buttonLock = this.state.buttonLock;
    }
    if (attribute === Attr.MODE) {
      this.state.manualMode = false;
      this.state.autoMode = value === Mode.AUTO || value === Mode.ECO;
      this.state.nightMode = value === Mode.NIGHT;
      this.state.rapidMode = value === Mode.RAPID;
      this.state.ecoMode = value === Mode.ECO;
      // Coway reports fan 0 while in Sleep.
      if (this.state.nightMode) {
        this.state.fanSpeed = 0;
      }
    }
    // Show the knock-on effects now (a mode moves the slider, a speed leaves auto)
    // rather than a poll later.
    this.pushPurifierState(this.state);
  }

  /** Cloud reports can lag by more than a minute. Use only scheduled online
   * reads, and never repeat a write that a user may have overridden. */
  private verifyCommands(s: PurifierState): void {
    for (const [key, command] of this.pending) {
      if (commandMatches(s, command)) {
        this.pending.delete(key);
      } else if (++command.misses >= 2) {
        this.platform.log.warn(`${this.device.nickname}: unconfirmed command ${command.attribute}=${command.value} after two status reads.`);
        this.pending.delete(key);
      }
    }
  }

  async refresh(): Promise<void> {
    const { Characteristic } = this.platform;
    try {
      const epoch = this.commandEpoch;
      const s = await this.client.readState(this.device);
      if (epoch !== this.commandEpoch) {
        // Read before a command landed; applying it would flip the tile back
        // until the next poll.
        this.failures = 0;
        return;
      }
      this.disconnected = false;
      this.state = s;
      if (this.failures >= FAILURES_BEFORE_WARNING) {
        this.platform.log.info(`${this.device.nickname}: Coway is reachable again.`);
      }
      this.failures = 0;

      if (!s.online) {
        this.purifier.updateCharacteristic(Characteristic.Active, this.noResponse());
        return;
      }

      this.verifyCommands(s);
      if (!is400S(this.device)) {
        s.buttonLock ??= this.accessory.context.buttonLock ?? false;
      }

      // Kept on the cached accessory so the next launch starts from it.
      if (Object.values(s.capabilities).some((v) => v !== undefined)
        && JSON.stringify(s.capabilities) !== JSON.stringify(this.accessory.context.capabilities ?? {})) {
        this.accessory.context.capabilities = s.capabilities;
        this.applyCapabilities();
        this.platform.log.info(`${this.device.nickname}: ${s.capabilities.productName ?? this.device.productModel}`
          + ` supports ${this.describeModes()}; light convention "${this.lightConvention}".`);
      }

      // A value only the enum convention can produce settles the ambiguity.
      const detected = detectLightConvention(s.lightRaw);
      if (detected && detected !== this.lightConvention) {
        this.lightConvention = detected;
        this.platform.log.info(
          `${this.device.nickname}: detected the "${detected}" panel-light convention.`);
      }

      this.pushPurifierState(s);

      this.airQuality.updateCharacteristic(Characteristic.AirQuality, toAirQuality(s.aqGrade));
      // Only publish a pollutant the model actually measures; a constant 0
      // would read as pristine air.
      if (s.pm10 !== undefined) {
        this.airQuality.updateCharacteristic(Characteristic.PM10Density, s.pm10);
      }
      if (s.pm25 !== undefined) {
        this.airQuality.updateCharacteristic(Characteristic.PM2_5Density, s.pm25);
      }

      this.updateFilter('Pre-Filter', 'pre-filter', s.preFilterPct);
      this.updateFilter('Max2 Filter', 'max2-filter', s.max2Pct);
      this.updateFilter('Odor Filter', 'odor-filter', s.odorFilterPct);

      this.light?.updateCharacteristic(
        Characteristic.On, isLightOn(s.lightRaw, this.lightConvention));
    } catch (err) {
      if (err instanceof DeviceAccessError || err instanceof CowayAuthError) {
        this.disconnect();
      }
      // One failure is usually a blip; a run of them means the user should know.
      this.failures++;
      const message = `Poll failed for ${this.device.nickname}: ${(err as Error).message}`;
      if (this.failures === FAILURES_BEFORE_WARNING
        || (this.failures > FAILURES_BEFORE_WARNING && this.failures % WARNING_REPEAT_EVERY === 0)) {
        this.platform.log.warn(`${message} (${this.failures} in a row)`);
      } else {
        this.platform.log.debug(message);
      }
    }
  }

  private manualStep(): number {
    // Auto Quiet shares the Sleep slider position but Manual must select Low.
    return this.state?.nightMode ? 1 : Math.max(2, this.state ? speedStep(this.state) : 0);
  }

  private pushPurifierState(s: PurifierState): void {
    const { Characteristic } = this.platform;
    this.purifier.updateCharacteristic(Characteristic.Active, s.isOn ? 1 : 0);
    this.purifier.updateCharacteristic(Characteristic.CurrentAirPurifierState, currentActivity(s));
    this.purifier.updateCharacteristic(Characteristic.TargetAirPurifierState, s.autoMode ? 1 : 0);
    this.purifier.updateCharacteristic(Characteristic.RotationSpeed, toRotationSpeed(speedStep(s)));
    if (!is400S(this.device)) {
      this.purifier.updateCharacteristic(Characteristic.LockPhysicalControls, s.buttonLock ? 1 : 0);
    }
    for (const m of MODE_SWITCHES) {
      this.modeSwitches.get(m.key)?.updateCharacteristic(Characteristic.On, s.isOn && Boolean(s[m.flag]));
    }
  }

  private updateFilter(label: string, subtype: string, pct: number | undefined): void {
    if (pct === undefined) {
      return;
    } // Model does not report this filter.
    const { Characteristic } = this.platform;
    const svc = this.filterService(label, subtype);
    svc.updateCharacteristic(Characteristic.FilterLifeLevel, pct);
    // Alerting at 0% would only report a filter already spent.
    svc.updateCharacteristic(
      Characteristic.FilterChangeIndication, pct < FILTER_CHANGE_BELOW_PCT ? 1 : 0);
  }
}
