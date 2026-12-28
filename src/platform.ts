import type {
  API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service,
} from 'homebridge';

import { CowayClient, type PurifierDevice } from './cowayClient.js';
import { DeviceFlow } from './cowayAuth.js';
import { AirmegaAccessory, showNoResponse } from './platformAccessory.js';
import { MAX_DISCOVERY_RETRY_S, PLATFORM_NAME, PLUGIN_NAME, POLL_INTERVAL_MS } from './settings.js';

interface CowayConfig extends PlatformConfig {
  exposeLight?: boolean;
  exposeModeSwitches?: boolean;
  lightConvention?: 'auto' | 'onOff' | 'mode';
}

export class CowayPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly accessories: PlatformAccessory[] = [];

  private readonly auth: DeviceFlow;
  private discoveredSession?: string;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private lastPrompt?: string;
  private discoveryAttempts = 0;
  private readonly managed: AirmegaAccessory[] = [];

  constructor(
    public readonly log: Logging,
    public readonly config: CowayConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.auth = new DeviceFlow(api.user.storagePath());
    api.on('didFinishLaunching', () => void this.tick('launch'));
    api.on('shutdown', () => {
      this.stopped = true;
      clearTimeout(this.timer);
    });
  }

  /** Homebridge replays cached accessories from disk before launching. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.push(accessory);
  }

  /** Schedule only after the previous operation finishes. Approval polling
   * follows Coway ID's interval and never triggers a device read until signed in. */
  private async tick(action: 'launch' | 'bridge' = 'bridge'): Promise<void> {
    let delay = POLL_INTERVAL_MS;
    try {
      const status = await this.auth.status(action);
      if (status.state !== 'connected') {
        this.blockCached();
        for (const accessory of this.managed) {
          accessory.disconnect();
        }
        if (status.state === 'pending') {
          if (this.lastPrompt !== status.code) {
            this.log.info(`Open ${status.url} and enter code ${status.code} to approve Homebridge. Keep this code private.`
              + ' If Coway says the code has expired, open the link again and re-enter it.');
            this.lastPrompt = status.code;
          }
          delay = status.retryMs;
        } else if (this.lastPrompt !== status.state) {
          this.log.warn('Coway is disconnected. Open Coway Airmega settings to sign in.');
          this.lastPrompt = status.state;
        }
        return;
      }
      this.lastPrompt = undefined;
      if (this.discoveredSession !== status.sessionId) {
        for (const accessory of this.managed) {
          accessory.disconnect();
        }
        await this.discover(status.sessionId);
        this.discoveredSession = status.sessionId;
        this.discoveryAttempts = 0;
      }
      for (const accessory of this.managed) {
        await accessory.refresh();
      }
    } catch (error) {
      this.blockCached();
      delay = Math.min(POLL_INTERVAL_MS * 2 ** this.discoveryAttempts++, MAX_DISCOVERY_RETRY_S * 1000);
      this.log.error(`Coway sign-in or discovery failed: ${(error as Error).message}. Retrying in ${delay / 1000}s.`);
    } finally {
      if (!this.stopped) {
        this.timer = setTimeout(() => void this.tick(), delay);
      }
    }
  }

  /** Until discovery attaches the real handlers, a cached accessory would answer
   * with its last saved values and accept commands that go nowhere. */
  private blockCached(): void {
    if (this.discoveredSession === undefined) {
      this.accessories.forEach((accessory) => showNoResponse(this, accessory));
    }
  }

  private async discover(sessionId: string): Promise<void> {
    const client = new CowayClient({
      accessToken: (rejected) => this.auth.accessToken(rejected, sessionId),
    });
    const purifierCategory = this.api.hap.Categories.AIR_PURIFIER;
    let devices: PurifierDevice[] = await client.listPurifiers();
    // Coway can list one purifier under more than one place; registering the
    // same UUID twice throws.
    devices = [...new Map(devices.map((d) => [d.deviceSerial, d])).values()];

    this.managed.length = 0;
    if (!devices.length) {
      this.log.warn('No air purifiers found on this Coway account.');
    }

    for (const device of devices) {
      const uuid = this.api.hap.uuid.generate(device.deviceSerial);
      const existing = this.accessories.find((a) => a.UUID === uuid);

      if (existing) {
        existing.context.device = device;
        // Accessories cached before this was set carry Categories.OTHER, which
        // HomeKit draws with a generic icon. Correcting it here fixes existing
        // installs on restart, without needing to re-pair.
        if (existing.category !== purifierCategory) {
          existing.category = purifierCategory;
          this.api.updatePlatformAccessories([existing]);
        }
        this.managed.push(new AirmegaAccessory(this, existing, client, device));
        this.log.info(`Restored ${device.nickname}`);
      } else {
        // Without an explicit category HomeKit falls back to a generic icon.
        const accessory = new this.api.platformAccessory(
          device.nickname, uuid, purifierCategory);
        accessory.context.device = device;
        this.managed.push(new AirmegaAccessory(this, accessory, client, device));
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.accessories.push(accessory);
        this.log.info(`Added ${device.nickname} (${device.productModel})`);
      }
    }

    // Drop accessories for purifiers no longer on the account.
    const live = new Set(devices.map((d) => this.api.hap.uuid.generate(d.deviceSerial)));
    const stale = this.accessories.filter((a) => !live.has(a.UUID));
    if (stale.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      for (const accessory of stale) {
        this.accessories.splice(this.accessories.indexOf(accessory), 1);
      }
      this.log.info(`Removed ${stale.length} purifier(s) no longer on the account.`);
    }
  }
}
