import * as hap from '@homebridge/hap-nodejs';
import { describe, expect, it, vi } from 'vitest';

import type { CowayClient, PurifierDevice } from './cowayClient.js';
import { DeviceAccessError, DeviceOfflineError } from './errors.js';
import { FakePlatformAccessory, makeLog } from './homebridge.harness.js';
import type { CowayPlatform } from './platform.js';
import { AirmegaAccessory } from './platformAccessory.js';
import type { PurifierState } from './purifierState.js';

const device = {
  nickname: 'Bedroom', productModel: 'AP-2015E', deviceSerial: 'SERIAL1',
} as PurifierDevice;

const state = (overrides: Partial<PurifierState> = {}): PurifierState => ({
  isOn: true, manualMode: true, autoMode: false, nightMode: false, rapidMode: false, ecoMode: false,
  fanSpeed: 2, online: true, capabilities: {}, ...overrides,
});

function makeAccessory(
  client: Partial<Record<keyof CowayClient, (...args: never[]) => unknown>> = {},
  config: Record<string, unknown> = {},
  dev: PurifierDevice = device,
) {
  const log = makeLog();
  const platform = {
    Service: hap.Service, Characteristic: hap.Characteristic, api: { hap }, config, log,
  } as unknown as CowayPlatform;
  const accessory = new FakePlatformAccessory(dev.nickname, hap.uuid.generate(dev.deviceSerial));
  // Everything HAP would log as a plugin warning, across every service.
  const hapWarnings: string[] = [];
  accessory.on(hap.AccessoryEventTypes.CHARACTERISTIC_WARNING, (w) => hapWarnings.push(w.message));
  const doubles = {
    control: vi.fn(() => Promise.resolve()),
    readState: vi.fn(() => Promise.resolve(state())),
    ...client,
  };
  const airmega = new AirmegaAccessory(platform, accessory as never, doubles as unknown as CowayClient, dev);
  const purifier = accessory.getService(hap.Service.AirPurifier)!;
  const active = purifier.getCharacteristic(hap.Characteristic.Active);
  const warnings: string[] = [];
  active.on(hap.CharacteristicEventTypes.CHARACTERISTIC_WARNING, (_type, message) => warnings.push(message));
  return { airmega, accessory, purifier, active, log, warnings, hapWarnings, client: doubles };
}

describe('AirmegaAccessory commands', () => {
  it('reports a failed cloud command to HomeKit as a communication failure, not an unhandled error', async () => {
    const { active, log, warnings } = makeAccessory({ control: () => Promise.reject(new Error('socket hang up')) });

    await expect(active.handleSetRequest(1)).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);

    expect(warnings).toEqual([]);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('socket hang up'));
  });

  it('resolves when the cloud accepts the command', async () => {
    const { active, warnings } = makeAccessory();

    await expect(active.handleSetRequest(1)).resolves.toBeUndefined();
    expect(warnings).toEqual([]);
  });
});

describe('AirmegaAccessory polling', () => {
  it('warns after repeated poll failures, not on the first, and says when it recovers', async () => {
    const readState = vi.fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue(state());
    const { airmega, log } = makeAccessory({ readState });

    await airmega.refresh();
    await airmega.refresh();
    expect(log.warn).not.toHaveBeenCalled();
    await airmega.refresh();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('timeout'));

    await airmega.refresh();
    expect(log.info).toHaveBeenCalledWith(expect.stringMatching(/reachable again/i));
  });

  it('does not show a false Off state when the initial device read is unauthorized', async () => {
    const readState = vi.fn().mockRejectedValueOnce(new DeviceAccessError('HTTP 401')).mockResolvedValue(state());
    const { airmega, active } = makeAccessory({ readState });
    await airmega.refresh();
    await expect(active.handleGetRequest()).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await airmega.refresh();
    await expect(active.handleGetRequest()).resolves.toBe(1);
  });

  it('stops serving old readings after sign-out and recovers on the next successful poll', async () => {
    const { airmega, active } = makeAccessory();
    await airmega.refresh();
    airmega.disconnect();
    await expect(active.handleGetRequest()).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await airmega.refresh();
    await expect(active.handleGetRequest()).resolves.toBe(1);
  });

  it('shows No Response while Coway reports the purifier offline', async () => {
    const { airmega, active } = makeAccessory({ readState: () => Promise.resolve(state({ online: false })) });

    await airmega.refresh();

    await expect(active.handleGetRequest()).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  });

  it('answers normally again once the purifier is back online', async () => {
    const readState = vi.fn()
      .mockResolvedValueOnce(state({ online: false }))
      .mockResolvedValue(state({ isOn: true }));
    const { airmega, active } = makeAccessory({ readState });

    await airmega.refresh();
    await airmega.refresh();

    await expect(active.handleGetRequest()).resolves.toBe(1);
  });
});

describe('AirmegaAccessory readings', () => {
  it('shows the top fan speed as 100%, not 99%', async () => {
    const { airmega, purifier } = makeAccessory({ readState: () => Promise.resolve(state({ fanSpeed: 3 })) });
    await airmega.refresh();
    expect(purifier.getCharacteristic(hap.Characteristic.RotationSpeed).value).toBe(100);
  });

  it.each([{ pct: 9, indication: 1 }, { pct: 10, indication: 0 }, { pct: 50, indication: 0 }])(
    'asks for a filter change below 10% life left ($pct% -> $indication)',
    async ({ pct, indication }) => {
      const { airmega, accessory } = makeAccessory({
        readState: () => Promise.resolve(state({ preFilterPct: pct })),
      });
      await airmega.refresh();
      const filter = accessory.getServiceById(hap.Service.FilterMaintenance, 'pre-filter')!;
      expect(filter.getCharacteristic(hap.Characteristic.FilterChangeIndication).value).toBe(indication);
    });
});

describe('AirmegaAccessory naming', () => {
  it('names each extra tile, so Home does not label them all with the purifier\'s name', async () => {
    const { airmega, accessory } = makeAccessory(
      { readState: () => Promise.resolve(state({ preFilterPct: 80 })) }, { exposeLight: true });
    await airmega.refresh();

    const name = (svc: hap.Service | undefined) => svc?.getCharacteristic(hap.Characteristic.ConfiguredName).value;
    expect(name(accessory.getService(hap.Service.AirQualitySensor))).toBe('Bedroom Air Quality');
    expect(name(accessory.getService(hap.Service.Lightbulb))).toBe('Bedroom Light');
    expect(name(accessory.getServiceById(hap.Service.FilterMaintenance, 'pre-filter'))).toBe('Bedroom Pre-Filter');
  });

  it('keeps a name the user changed in the Home app', () => {
    const first = makeAccessory();
    const aq = first.accessory.getService(hap.Service.AirQualitySensor)!;
    aq.setCharacteristic(hap.Characteristic.ConfiguredName, 'Nursery Air');

    // Restored from the cache on the next launch.
    new AirmegaAccessory(
      { Service: hap.Service, Characteristic: hap.Characteristic, api: { hap }, config: {}, log: makeLog() } as never,
      first.accessory as never, first.client as never, device);
    expect(aq.getCharacteristic(hap.Characteristic.ConfiguredName).value).toBe('Nursery Air');
  });

  it('marks the purifier as the primary service', () => {
    const { purifier } = makeAccessory();
    expect(purifier.isPrimaryService).toBe(true);
  });
});

describe('AirmegaAccessory per-model capabilities', () => {
  const model = (productModel: string) => ({ ...device, productModel });
  const switches = (accessory: FakePlatformAccessory) => accessory.services
    .filter((svc) => svc.UUID === hap.Service.Switch.UUID).map((svc) => svc.subtype).sort();

  it('drives the 250S panel light with its inverted convention by default', async () => {
    const { accessory, client } = makeAccessory({}, { exposeLight: true }, model('AP-1719A'));
    const light = accessory.getService(hap.Service.Lightbulb)!;

    await light.getCharacteristic(hap.Characteristic.On).handleSetRequest(true);

    expect(client.control).toHaveBeenCalledWith(expect.anything(), '0007', '0');
  });

  it('still honours an explicit light convention over the model default', async () => {
    const { accessory, client } = makeAccessory(
      {}, { exposeLight: true, lightConvention: 'onOff' }, model('AP-1719A'));
    await accessory.getService(hap.Service.Lightbulb)!
      .getCharacteristic(hap.Characteristic.On).handleSetRequest(true);
    expect(client.control).toHaveBeenCalledWith(expect.anything(), '0007', '2');
  });

  it.each([
    ['AP-2015E', ['night']],
    ['AP-1719A', ['night', 'rapid']],
    ['AP-1512HHS', ['eco']],
    ['AP-9999X', ['eco', 'night', 'rapid']],
  ])('offers only the mode switches a %s supports', (productModel, expected) => {
    const { accessory } = makeAccessory({}, { exposeModeSwitches: true }, model(productModel));
    expect(switches(accessory)).toEqual(expected);
  });

  it('removes cached lock and density readings on a 400S across polls', async () => {
    const { accessory, purifier, client } = makeAccessory({}, {}, model('AP-1720G'));
    expect(purifier.testCharacteristic(hap.Characteristic.LockPhysicalControls)).toBe(true);
    accessory.context.buttonLock = true;
    const air = accessory.getService(hap.Service.AirQualitySensor)!;
    air.getCharacteristic(hap.Characteristic.PM10Density);
    air.getCharacteristic(hap.Characteristic.PM2_5Density);
    const restored = new AirmegaAccessory(
      { Service: hap.Service, Characteristic: hap.Characteristic, api: { hap }, config: {}, log: makeLog() } as never,
      accessory as never, client as never, device);
    await restored.refresh();
    expect(purifier.testCharacteristic(hap.Characteristic.LockPhysicalControls)).toBe(false);
    expect(accessory.context.buttonLock).toBeUndefined();
    expect(air.testCharacteristic(hap.Characteristic.PM10Density)).toBe(false);
    expect(air.testCharacteristic(hap.Characteristic.PM2_5Density)).toBe(false);
  });

  it('removes a cached mode switch the model does not support', () => {
    const accessory = new FakePlatformAccessory('Bedroom', hap.uuid.generate('SERIAL1'));
    accessory.addService(hap.Service.Switch, 'Bedroom Rapid Mode', 'rapid');
    new AirmegaAccessory(
      { Service: hap.Service, Characteristic: hap.Characteristic, api: { hap },
        config: { exposeModeSwitches: true }, log: makeLog() } as never,
      accessory as never, { control: vi.fn(), readState: vi.fn() } as never, model('AP-2015E'));
    expect(switches(accessory)).toEqual(['night']);
  });
});

describe('AirmegaAccessory write coalescing', () => {
  const speed = (purifier: hap.Service) => purifier.getCharacteristic(hap.Characteristic.RotationSpeed);

  async function onAndPolled(client = {}) {
    const made = makeAccessory(client);
    await made.airmega.refresh();
    made.client.control.mockClear();
    return made;
  }

  it('sends one command for a burst of slider changes, at the final position', async () => {
    vi.useFakeTimers();
    const { purifier, client } = await onAndPolled();

    const writes = [33, 67, 100].map((v) => speed(purifier).handleSetRequest(v));
    await vi.advanceTimersByTimeAsync(300);
    await Promise.all(writes);

    expect(client.control).toHaveBeenCalledTimes(1);
    expect(client.control).toHaveBeenCalledWith(expect.anything(), '0003', '3');
    vi.useRealTimers();
  });

  it('drops a pending speed change when the purifier is turned off', async () => {
    vi.useFakeTimers();
    const { purifier, active, client } = await onAndPolled();

    const pending = speed(purifier).handleSetRequest(67);
    await active.handleSetRequest(0);
    await vi.advanceTimersByTimeAsync(300);
    await pending;

    expect(client.control.mock.calls.map((c) => (c as unknown[])[1])).toEqual(['0001']);
    vi.useRealTimers();
  });

  it('reports a failed coalesced write to every waiting slider change', async () => {
    vi.useFakeTimers();
    const { purifier, client } = await onAndPolled();
    client.control.mockRejectedValue(new Error('socket hang up'));

    const writes = [33, 100].map((v) => speed(purifier).handleSetRequest(v));
    const settled = Promise.allSettled(writes);
    await vi.advanceTimersByTimeAsync(300);

    expect((await settled).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    vi.useRealTimers();
  });

  it('ignores a poll that was already in flight when a command went out', async () => {
    vi.useFakeTimers();
    let finishRead: (s: PurifierState) => void = () => {};
    const readState = vi.fn()
      .mockResolvedValueOnce(state({ fanSpeed: 1 }))
      .mockImplementationOnce(() => new Promise((resolve) => {
        finishRead = resolve;
      }))
      .mockResolvedValue(state({ fanSpeed: 3 }));
    const { airmega, purifier } = await onAndPolled({ readState });

    const poll = airmega.refresh(); // starts reading the pre-command state
    const write = speed(purifier).handleSetRequest(100);
    await vi.advanceTimersByTimeAsync(300);
    await write;
    finishRead(state({ fanSpeed: 1 })); // the stale snapshot lands after the command
    await poll;

    expect(speed(purifier).value).toBe(100);
    vi.useRealTimers();
  });
});

describe('AirmegaAccessory capabilities reported by the device', () => {
  const unknown = { ...device, productModel: 'AP-9999X' };
  const switches = (accessory: FakePlatformAccessory) => accessory.services
    .filter((svc) => svc.UUID === hap.Service.Switch.UUID).map((svc) => svc.subtype).sort();
  const reporting = (capabilities: PurifierState['capabilities']) =>
    ({ readState: () => Promise.resolve(state({ capabilities })) });

  it('narrows the mode switches to what the device lists once it has been read', async () => {
    const { airmega, accessory } = makeAccessory(reporting({ modes: ['night'] }), { exposeModeSwitches: true }, unknown);
    expect(switches(accessory)).toEqual(['eco', 'night', 'rapid']);

    await airmega.refresh();
    expect(switches(accessory)).toEqual(['night']);
  });

  it('uses Coway\'s product name when the device lists no modes', async () => {
    const { airmega, accessory } = makeAccessory(
      reporting({ productName: 'Airmega 250S' }), { exposeModeSwitches: true }, unknown);
    await airmega.refresh();
    expect(switches(accessory)).toEqual(['night', 'rapid']);
  });

  it('adopts the light convention the device declares', async () => {
    const { airmega, accessory, client } = makeAccessory(reporting({ light: 'mode' }), { exposeLight: true }, unknown);
    await airmega.refresh();

    await accessory.getService(hap.Service.Lightbulb)!.getCharacteristic(hap.Characteristic.On).handleSetRequest(true);
    expect(client.control).toHaveBeenCalledWith(expect.anything(), '0007', '0');
  });

  it('still lets an explicit light setting win', async () => {
    const { airmega, accessory, client } = makeAccessory(
      reporting({ light: 'mode' }), { exposeLight: true, lightConvention: 'onOff' }, unknown);
    await airmega.refresh();

    await accessory.getService(hap.Service.Lightbulb)!.getCharacteristic(hap.Characteristic.On).handleSetRequest(true);
    expect(client.control).toHaveBeenCalledWith(expect.anything(), '0007', '2');
  });

  it('remembers what the device declared across restarts, before the first poll', async () => {
    const first = makeAccessory(reporting({ modes: ['night'] }), { exposeModeSwitches: true }, unknown);
    await first.airmega.refresh();

    new AirmegaAccessory(
      { Service: hap.Service, Characteristic: hap.Characteristic, api: { hap },
        config: { exposeModeSwitches: true }, log: makeLog() } as never,
      first.accessory as never, first.client as never, unknown);
    expect(switches(first.accessory)).toEqual(['night']);
  });
});

describe('AirmegaAccessory HAP hygiene', () => {
  it('builds every tile without HAP warnings', async () => {
    const { airmega, hapWarnings } = makeAccessory(
      { readState: () => Promise.resolve(state({ preFilterPct: 80, max2Pct: 90, odorFilterPct: 70 })) },
      { exposeLight: true, exposeModeSwitches: true });
    await airmega.refresh();
    expect(hapWarnings).toEqual([]);
  });

  it('shows Night mode at the Sleep step as soon as it is selected, not a poll later', async () => {
    const { airmega, accessory, purifier } = makeAccessory(
      { readState: () => Promise.resolve(state({ fanSpeed: 2 })) }, { exposeModeSwitches: true });
    await airmega.refresh();

    await accessory.getServiceById(hap.Service.Switch, 'night')!
      .getCharacteristic(hap.Characteristic.On).handleSetRequest(true);

    expect(purifier.getCharacteristic(hap.Characteristic.RotationSpeed).value).toBe(25);
  });
});

describe('AirmegaAccessory four-step speed slider', () => {
  const speed = (purifier: hap.Service) => purifier.getCharacteristic(hap.Characteristic.RotationSpeed);
  const sent = (control: ReturnType<typeof vi.fn>) => control.mock.calls.map((c) => [c[1], c[2]]);

  it('snaps the slider to four positions', () => {
    const { purifier } = makeAccessory();
    expect(speed(purifier).props.minStep).toBe(25);
  });

  it('shows Sleep as 25%, distinct from Low at 50%', async () => {
    const sleeping = makeAccessory({ readState: () => Promise.resolve(state({ nightMode: true, fanSpeed: 0 })) });
    await sleeping.airmega.refresh();
    expect(speed(sleeping.purifier).value).toBe(25);

    const low = makeAccessory({ readState: () => Promise.resolve(state({ fanSpeed: 1 })) });
    await low.airmega.refresh();
    expect(speed(low.purifier).value).toBe(50);
  });

  it('enters Sleep when the slider is set to its lowest step', async () => {
    vi.useFakeTimers();
    const { airmega, purifier, client } = makeAccessory();
    await airmega.refresh();
    client.control.mockClear();

    const write = speed(purifier).handleSetRequest(25);
    await vi.advanceTimersByTimeAsync(300);
    await write;

    expect(sent(client.control)).toEqual([['0002', '2']]);
    vi.useRealTimers();
  });

  it('keeps Sleep when Manual is chosen while sleeping', async () => {
    const { airmega, purifier, client } = makeAccessory({
      readState: () => Promise.resolve(state({ nightMode: true, fanSpeed: 0 })),
    });
    await airmega.refresh();
    client.control.mockClear();

    await purifier.getCharacteristic(hap.Characteristic.TargetAirPurifierState).handleSetRequest(0);

    expect(sent(client.control)).toEqual([['0002', '2']]);
  });

  it('steps up to Low when the Night switch is turned off', async () => {
    const { airmega, accessory, client } = makeAccessory(
      { readState: () => Promise.resolve(state({ nightMode: true, fanSpeed: 0 })) }, { exposeModeSwitches: true });
    await airmega.refresh();
    client.control.mockClear();

    await accessory.getServiceById(hap.Service.Switch, 'night')!
      .getCharacteristic(hap.Characteristic.On).handleSetRequest(false);

    expect(sent(client.control)).toEqual([['0003', '1']]);
  });
});

describe('Coway status reconciliation', () => {
  it.each([
    [state({ autoMode: true, fanSpeed: 0 }), 25, 2, false],
    [state({ autoMode: true, ecoMode: true, fanSpeed: 0 }), 0, 1, false],
    [state({ isOn: false, nightMode: true }), 0, 0, false],
  ] as const)('maps Quiet, Eco and off to distinct readings %o', async (reading, speed, current, night) => {
    const { airmega, purifier, accessory, client } = makeAccessory(
      { readState: async () => reading }, { exposeModeSwitches: true });
    await airmega.refresh();
    expect(purifier.getCharacteristic(hap.Characteristic.RotationSpeed).value).toBe(speed);
    expect(purifier.getCharacteristic(hap.Characteristic.CurrentAirPurifierState).value).toBe(current);
    expect(accessory.getServiceById(hap.Service.Switch, 'night')!.getCharacteristic(hap.Characteristic.On).value).toBe(night);
    if (reading.autoMode) {
      await purifier.getCharacteristic(hap.Characteristic.TargetAirPurifierState).handleSetRequest(0);
      expect(client.control).toHaveBeenCalledWith(device, '0003', '1');
    }
  });

  it('does not send controls to a known offline device', async () => {
    const { airmega, active, client } = makeAccessory({ readState: async () => state({ online: false }) });
    await airmega.refresh();
    await expect(active.handleSetRequest(1)).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    expect(client.control).not.toHaveBeenCalled();
  });

  it('shows No Response immediately after an offline rejection, until a successful poll', async () => {
    const { airmega, active } = makeAccessory({ control: async () => {
      throw new DeviceOfflineError();
    } });
    await airmega.refresh();
    await expect(active.handleSetRequest(0)).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await expect(active.handleGetRequest()).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await airmega.refresh();
    expect(await active.handleGetRequest()).toBe(1);
  });

  it('ignores an older power response that arrives after the newer command', async () => {
    const older = Promise.withResolvers<void>();
    const control = vi.fn().mockReturnValueOnce(older.promise).mockResolvedValue(undefined);
    const { airmega, active, log } = makeAccessory({ control });
    await airmega.refresh();
    const first = active.handleSetRequest(0);
    await active.handleSetRequest(1);
    older.resolve();
    await first;
    expect(await active.handleGetRequest()).toBe(1);
    await airmega.refresh();
    await airmega.refresh();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('warns once on persistent mismatch, without retrying power or polling early', async () => {
    const { airmega, active, client, log } = makeAccessory();
    await airmega.refresh();
    await active.handleSetRequest(0);
    expect(client.readState).toHaveBeenCalledTimes(1);
    await airmega.refresh();
    expect(log.warn).not.toHaveBeenCalled();
    await airmega.refresh();
    await airmega.refresh();
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/unconfirmed.*0001=0/i));
    expect(active.value).toBe(1);
    expect(client.control).toHaveBeenCalledTimes(1);
  });

  it('clears verification after a delayed match, ignoring later changes', async () => {
    const readState = vi.fn().mockResolvedValueOnce(state()).mockResolvedValueOnce(state({ isOn: false }))
      .mockResolvedValue(state());
    const { airmega, active, log } = makeAccessory({ readState });
    await active.handleSetRequest(0);
    for (let i = 0; i < 4; i++) {
      await airmega.refresh();
    }
    expect(log.warn).not.toHaveBeenCalled();
  });
});
