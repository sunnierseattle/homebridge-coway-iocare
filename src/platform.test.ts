import * as hap from '@homebridge/hap-nodejs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PurifierDevice } from './cowayClient.js';
import { FakePlatformAccessory, makeApi, makeLog } from './homebridge.harness.js';
import { CowayPlatform } from './platform.js';

const status = vi.fn();
vi.mock('./cowayAuth.js', () => ({ DeviceFlow: class {
  status = status;
} }));

const client = {
  listPurifiers: vi.fn<() => Promise<PurifierDevice[]>>(),
  readState: vi.fn(),
  control: vi.fn(),
};
// A constructor that hands back the shared double, so tests can steer it.
vi.mock('./cowayClient.js', () => ({ CowayClient: class {
  constructor() {
    return client;
  }
} }));

const device = (serial: string): PurifierDevice => ({
  deviceSerial: serial, nickname: `Purifier ${serial}`, placeId: 'P', region: 'NUS', modelCode: 'M', productModel: 'AP-2015E',
});

function start(config: Record<string, unknown> = {}, cached: FakePlatformAccessory[] = []) {
  const api = makeApi();
  const log = makeLog();
  const platform = new CowayPlatform(log as never, { platform: 'CowayAirmega', ...config }, api as never);
  cached.forEach((accessory) => platform.configureAccessory(accessory as never));
  api.emit('didFinishLaunching');
  return { api, log };
}

/** What Homebridge restores from disk: services and last values, but no handlers. */
function cachedPurifier(serial: string) {
  const { Service: S, Characteristic: C, uuid } = hap;
  const accessory = new FakePlatformAccessory(`Purifier ${serial}`, uuid.generate(serial));
  const purifier = accessory.addService(S.AirPurifier, 'Purifier');
  purifier.getCharacteristic(C.Active).updateValue(1);
  const light = accessory.addService(S.Lightbulb, 'Light');
  const night = accessory.addService(S.Switch, 'Night', 'night');
  const air = accessory.addService(S.AirQualitySensor, 'Air');
  const controls = {
    active: purifier.getCharacteristic(C.Active),
    target: purifier.getCharacteristic(C.TargetAirPurifierState),
    speed: purifier.getCharacteristic(C.RotationSpeed),
    light: light.getCharacteristic(C.On),
    night: night.getCharacteristic(C.On),
  };
  return { accessory, controls, activity: purifier.getCharacteristic(C.CurrentAirPurifierState), air: air.getCharacteristic(C.AirQuality) };
}

const NO_RESPONSE = hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;

describe('CowayPlatform', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    status.mockReset().mockResolvedValue({ state: 'connected', sessionId: 'first' });
    client.readState.mockRejectedValue(new Error('not under test'));
  });
  afterEach(() => vi.useRealTimers());

  it('retries discovery with growing delays when Coway is unreachable at startup', async () => {
    client.listPurifiers
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockRejectedValueOnce(new Error('fetch failed'))
      .mockResolvedValue([device('A')]);
    const { api } = start();

    await vi.advanceTimersByTimeAsync(0);
    expect(client.listPurifiers).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.listPurifiers).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.listPurifiers).toHaveBeenCalledTimes(2); // second wait is longer
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.listPurifiers).toHaveBeenCalledTimes(3);
    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(1);
  });

  it('logs a shared code once, then discovers devices after approval without a restart', async () => {
    const prompt = { state: 'pending', url: 'https://id.coway.com/approve', code: 'ABCD', retryMs: 5000 };
    status.mockResolvedValueOnce(prompt).mockResolvedValueOnce(prompt);
    client.listPurifiers.mockResolvedValue([device('AA')]);
    const { log } = start({ username: 'old', password: 'ignored' });
    await vi.advanceTimersByTimeAsync(9999);
    expect(client.listPurifiers).not.toHaveBeenCalled();
    expect(log.info.mock.calls.filter(([line]) => line.includes('ABCD'))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.listPurifiers).toHaveBeenCalledTimes(1);
  });

  it('logs the filled-in link, with the plain link and code as a fallback', async () => {
    status.mockResolvedValueOnce({
      state: 'pending', url: 'https://id.coway.com/approve?user_code=ABCD', plainUrl: 'https://id.coway.com/approve',
      code: 'ABCD', retryMs: 5000,
    });
    const { log } = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(log.info).toHaveBeenCalledWith(expect.stringMatching(
      /Open https:\/\/id\.coway\.com\/approve\?user_code=ABCD .*open https:\/\/id\.coway\.com\/approve and enter code ABCD/));
  });

  it.each([
    ['approval is pending', () => status.mockResolvedValueOnce({ state: 'pending', url: 'u', code: 'C', retryMs: 5000 })],
    ['sign-in expired', () => status.mockResolvedValueOnce({ state: 'expired' })],
    ['Coway is unreachable', () => client.listPurifiers.mockRejectedValueOnce(new Error('fetch failed'))],
  ])('shows No Response for a cached purifier while %s, then recovers', async (_, arrange) => {
    arrange();
    client.listPurifiers.mockResolvedValue([device('AA')]);
    const { accessory, controls, activity, air } = cachedPurifier('AA');
    start({ exposeLight: true, exposeModeSwitches: true }, [accessory]);
    await vi.advanceTimersByTimeAsync(0);

    for (const c of [...Object.values(controls), activity, air]) {
      await expect(c.handleGetRequest()).rejects.toBe(NO_RESPONSE);
    }
    for (const c of Object.values(controls)) {
      await expect(c.handleSetRequest(1)).rejects.toBe(NO_RESPONSE);
    }
    expect(client.control).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    for (const c of [...Object.values(controls), activity, air]) {
      await expect(c.handleGetRequest()).resolves.toBeDefined();
    }
    await controls.light.handleSetRequest(true);
    expect(client.control).toHaveBeenCalledTimes(1);
  });

  it('leaves a leftover light alone when the light is not exposed', async () => {
    status.mockResolvedValue({ state: 'signedOut' });
    const { accessory, controls } = cachedPurifier('AA');
    start({}, [accessory]);
    await vi.advanceTimersByTimeAsync(0);
    await expect(controls.light.handleGetRequest()).resolves.toBeDefined();
    await expect(controls.active.handleGetRequest()).rejects.toBe(NO_RESPONSE);
  });

  it('waits while signed out and notices UI approval without a restart', async () => {
    status.mockResolvedValueOnce({ state: 'signedOut' });
    client.listPurifiers.mockResolvedValue([device('AA')]);
    start();
    await vi.advanceTimersByTimeAsync(59999);
    expect(client.listPurifiers).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.listPurifiers).toHaveBeenCalledTimes(1);
  });

  it('replaces old accessories after a different sign-in between ticks', async () => {
    client.listPurifiers.mockResolvedValueOnce([device('AA')]).mockResolvedValue([device('BB')]);
    const { api } = start();
    await vi.advanceTimersByTimeAsync(0);
    const old = api.registerPlatformAccessories.mock.calls[0][2][0];
    status.mockResolvedValue({ state: 'connected', sessionId: 'second' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith(expect.anything(), expect.anything(), [old]);
    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(2);
    expect(client.readState.mock.calls.map(([d]) => d.deviceSerial)).toEqual(['AA', 'BB', 'BB']);
  });

  it('reuses matching accessories after reauthorization and removes stale ones even for an empty account', async () => {
    client.listPurifiers.mockResolvedValueOnce([device('AA')]).mockResolvedValueOnce([device('AA')]).mockResolvedValue([]);
    const { api } = start();
    await vi.advanceTimersByTimeAsync(0);
    status.mockResolvedValue({ state: 'connected', sessionId: 'renewed' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(1);
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
    status.mockResolvedValue({ state: 'connected', sessionId: 'empty' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.unregisterPlatformAccessories).toHaveBeenCalledTimes(1);
    expect(client.readState).toHaveBeenCalledTimes(2);
  });

  it('stops a pending discovery retry when Homebridge shuts down', async () => {
    client.listPurifiers.mockRejectedValue(new Error('fetch failed'));
    const { api } = start();
    await vi.advanceTimersByTimeAsync(0);

    api.emit('shutdown');
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(client.listPurifiers).toHaveBeenCalledTimes(1);
  });

  it('registers a purifier once even if Coway lists it under two places', async () => {
    client.listPurifiers.mockResolvedValue([device('A'), device('A')]);
    const { api } = start();
    await vi.advanceTimersByTimeAsync(0);

    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(1);
    expect(api.registerPlatformAccessories.mock.calls[0][2]).toHaveLength(1);
  });

  it.each([undefined, 30, 45, 90, 'abc', null, Number.NaN])(
    'polls every minute and silently ignores legacy pollIntervalSeconds (%s)',
    async (value) => {
      client.listPurifiers.mockResolvedValue([device('A')]);
      const { log } = start(value === undefined ? {} : { pollIntervalSeconds: value });
      await vi.advanceTimersByTimeAsync(0);
      client.readState.mockClear();

      expect(log.warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(client.readState).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(client.readState).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.readState).toHaveBeenCalledTimes(2);
    });

  it('allows a full minute after a slow poll completes before reading again', async () => {
    client.listPurifiers.mockResolvedValue([device('A')]);
    client.readState.mockImplementationOnce(() => new Promise((resolve) => {
      setTimeout(() => resolve({ online: false }), 8000);
    }));
    start();
    await vi.advanceTimersByTimeAsync(67_999);
    expect(client.readState).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(client.readState).toHaveBeenCalledTimes(2);
  });

  it('skips a poll while the previous one is still running', async () => {
    client.listPurifiers.mockResolvedValue([device('A')]);
    client.readState
      .mockRejectedValueOnce(new Error('first poll settles'))
      .mockImplementation(() => new Promise(() => {})); // later polls hang
    start();
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(client.readState).toHaveBeenCalledTimes(2);
  });
});
