import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PurifierDevice } from './cowayClient.js';
import { makeApi, makeLog } from './homebridge.harness.js';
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

function start(config: Record<string, unknown> = {}) {
  const api = makeApi();
  const log = makeLog();
  new CowayPlatform(log as never, { platform: 'CowayAirmega', ...config }, api as never);
  api.emit('didFinishLaunching');
  return { api, log };
}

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
