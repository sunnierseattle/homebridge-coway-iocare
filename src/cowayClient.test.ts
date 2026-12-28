import { afterEach, describe, expect, it, vi } from 'vitest';

import { CowayClient } from './cowayClient.js';
import { DeviceAccessError, DeviceOfflineError, ServerMaintenanceError } from './errors.js';

describe('CowayClient requests', () => {
  const device = {
    deviceSerial: 'S1', nickname: 'Bedroom', placeId: 'P1', region: 'NUS', modelCode: 'M', productModel: 'AP-2015E',
  };
  const json = (status: number, body: unknown = {}) => ({
    ok: status >= 200 && status < 300, status, json: async () => body,
  });

  function makeRequestClient() {
    const deps = {
      accessToken: vi.fn(async (rejected?: string) => rejected ? 'fresh' : 'access'),
      sleep: vi.fn().mockResolvedValue(undefined),
    };
    return { client: new CowayClient(deps, deps.sleep), deps };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('refreshes the session and retries once when Coway rejects the token early', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(401))
      .mockResolvedValueOnce(json(200));
    vi.stubGlobal('fetch', fetch);
    const { client, deps } = makeRequestClient();

    await client.control(device, '0001', '1');

    expect(deps.accessToken).toHaveBeenLastCalledWith('access');
    expect(fetch.mock.calls[1][1].headers.authorization).toBe('Bearer fresh');
  });

  it('stops after one retry on a persistent production 401 without signing out', async () => {
    const fetch = vi.fn().mockResolvedValue(json(401));
    vi.stubGlobal('fetch', fetch);
    const { client, deps } = makeRequestClient();
    await expect(client.readState(device)).rejects.toThrow(/401/);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(deps.accessToken).toHaveBeenCalledTimes(2);
  });

  it('includes the endpoint and trace ID without the serial when access is refused', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(401, { traceId: 'trace-123' })));
    const { client } = makeRequestClient();
    const error = await client.readState(device).catch((err) => err);
    expect(error).toBeInstanceOf(DeviceAccessError);
    expect(error.message).toMatch(/401.*connection.*trace-123/);
    expect(error.message).not.toContain(device.deviceSerial);
  });

  it('retries a server error with backoff, then succeeds', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(json(503))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(json(200)));
    const { client, deps } = makeRequestClient();

    await client.control(device, '0001', '1');

    expect(deps.sleep).toHaveBeenCalledTimes(2);
    expect(deps.sleep.mock.calls[1][0]).toBeGreaterThan(deps.sleep.mock.calls[0][0]);
  });

  it('gives up after a bounded number of retries', async () => {
    const fetch = vi.fn().mockResolvedValue(json(500));
    vi.stubGlobal('fetch', fetch);
    const { client } = makeRequestClient();

    await expect(client.control(device, '0001', '1')).rejects.toThrow(/500/);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not retry a request Coway rejected outright', async () => {
    const fetch = vi.fn().mockResolvedValue(json(400));
    vi.stubGlobal('fetch', fetch);
    const { client } = makeRequestClient();

    await expect(client.control(device, '0001', '1')).rejects.toThrow(/400/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sets a timeout on every request, so a hung connection cannot stall a poll', async () => {
    const fetch = vi.fn().mockResolvedValue(json(200));
    vi.stubGlobal('fetch', fetch);
    const { client } = makeRequestClient();

    await client.control(device, '0001', '1');

    expect(fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('reads filter supplies at most every 10 minutes, not on every poll', async () => {
    vi.useFakeTimers();
    const supplies = json(200, { code: 'S1000', data: { suppliesList: [{ supplyNm: 'Pre-Filter', filterRemain: 80 }] } });
    const fetch = vi.fn().mockResolvedValue(supplies);
    vi.stubGlobal('fetch', fetch);
    const { client } = makeRequestClient();

    expect(await client.fetchFilters(device)).toEqual([{ name: 'Pre-Filter', remainPct: 80 }]);
    expect(await client.fetchFilters(device)).toEqual([{ name: 'Pre-Filter', remainPct: 80 }]);
    expect(fetch).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    await client.fetchFilters(device);
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('reads supplies from the official API host, without the webview-only membershipType', async () => {
    const fetch = vi.fn().mockResolvedValue(json(200, { code: 'S1000', data: { suppliesList: [] } }));
    vi.stubGlobal('fetch', fetch);
    const { client } = makeRequestClient();

    await client.fetchFilters(device);

    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe('https://iocare.iotsvc.coway.com/api/v1/com/places/P1/devices/S1/supplies');
    expect(Object.fromEntries(url.searchParams)).toEqual({ membershipYn: 'N', langCd: 'en' });
  });

  it('drops filters Coway says not to display', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json(200, { code: 'S1000', data: { suppliesList: [
      { supplyNm: 'Pre-Filter', filterRemain: 0, filterRemainStatus: 'REPLACE_IMMEDIATELY' },
      { supplyNm: 'Max2 Filter', filterRemain: 81, filterRemainStatus: 'AVAILABLE' },
      { supplyNm: 'Odor Filter', filterRemain: 0, filterRemainStatus: 'NONE' },
      { supplyNm: 'Other', filterRemain: 0, filterRemainStatus: 'UNAVAILABLE' },
    ] } })));
    const { client } = makeRequestClient();

    expect(await client.fetchFilters(device)).toEqual([
      { name: 'Pre-Filter', remainPct: 0 }, { name: 'Max2 Filter', remainPct: 81 }]);
  });
});

describe('CowayClient JSON API', () => {
  const device = {
    deviceSerial: 'S1', nickname: 'Bedroom', placeId: 'P1', region: 'NUS', modelCode: 'M', productModel: 'AP-1720G',
  };
  const reply = (body: unknown, status = 200) => ({
    ok: status >= 200 && status < 300, status, json: async () => body,
  });
  const ok = (data: unknown) => ({ code: 'S1000', message: 'OK', data });
  /** Answer each request by the path it asks for. */
  const route = (table: Record<string, unknown>) => vi.fn(async (url: string | URL) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/connection') && !('/connection' in table)) {
      return reply(ok({ isConnection: true }));
    }
    const key = Object.keys(table).find((k) => path.endsWith(k));
    return key ? reply(table[key]) : reply({ code: 'E9000' }, 404);
  });

  function makeClient() {
    return new CowayClient({ accessToken: async () => 'access' }, async () => {});
  }

  afterEach(() => vi.unstubAllGlobals());

  it('checks connection first and skips all other reads while offline', async () => {
    const fetch = route({ '/connection': ok({ isConnection: false }) });
    vi.stubGlobal('fetch', fetch);
    expect((await makeClient().readState(device)).online).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toMatch(/com\/devices\/S1\/connection$/);
  });

  it('rejects malformed connection data', async () => {
    vi.stubGlobal('fetch', route({ '/connection': ok({ isConnection: 'false' }) }));
    await expect(makeClient().readState(device)).rejects.toThrow(/connection/);
  });

  it.each(['AP-2015E', 'AP-1515G', 'AP-1512HHS', 'AP-1519P'])(
    'uses status grades without requesting relative particle counts on %s', async (productModel) => {
      const fetch = route({
        '/status': ok({ statusInfo: { attributes: { '0001': 1, '000E': '3', '002F': 1 } } }),
        '/supplies': ok({ suppliesList: [] }),
      });
      vi.stubGlobal('fetch', fetch);
      const s = await makeClient().readState({ ...device, productModel });
      expect(s).toMatchObject({ aqGrade: 3, pm10: undefined, pm25: undefined });
      expect(fetch.mock.calls.some(([url]) => String(url).includes('iaq-info'))).toBe(false);
    });

  it.each([[{ '002F': '2' }, 2], [{ '000E': 0, '002F': 2 }, undefined], [{}, undefined]] as const)(
    'handles absent and unknown grades %o', async (attrs, grade) => {
      vi.stubGlobal('fetch', route({
        '/status': ok({ statusInfo: { attributes: { '0001': 1, ...attrs } } }),
        '/supplies': ok({ suppliesList: [] }),
      }));
      expect((await makeClient().readState({ ...device, productModel: 'AP-2015E' })).aqGrade).toBe(grade);
    });

  it('reads state from the status, iaq-info and supplies endpoints, not the webview', async () => {
    const fetch = route({
      '/com/devices/S1/status': ok({ statusInfo: { attributes: { '0001': 1, '0002': 2, '0003': 0, '0007': 2 } } }),
      '/air/devices/S1/iaq-info': ok({ pmType: 'pm10', iaqValue: 12, iaqGrade: 2, iaqList: [] }),
      '/supplies': ok({ suppliesList: [{ supplyNm: 'Pre-Filter', filterRemain: 40, filterRemainStatus: 'AVAILABLE' }] }),
    });
    vi.stubGlobal('fetch', fetch);

    const s = await makeClient().readState(device);

    expect(s).toMatchObject({ isOn: true, nightMode: true, lightRaw: 2, online: true, aqGrade: 2, pm10: 12, preFilterPct: 40 });
    for (const [url, init] of fetch.mock.calls as unknown as [string, RequestInit][]) {
      expect(new URL(url).host).toBe('iocare.iotsvc.coway.com');
      expect((init.headers as Record<string, string>).region).toBe('NUS');
    }
  });

  it('asks iaq-info for the region', async () => {
    const fetch = route({
      '/status': ok({ statusInfo: { attributes: { '0001': 1 } } }), '/iaq-info': ok({}), '/supplies': ok({ suppliesList: [] }),
    });
    vi.stubGlobal('fetch', fetch);
    await makeClient().readState(device);
    const iaqUrl = fetch.mock.calls.map(([u]) => new URL(u)).find((u) => u.pathname.endsWith('/iaq-info'))!;
    expect(iaqUrl.searchParams.get('region')).toBe('NUS');
  });

  it('reports the device offline when iaq-info answers F1014', async () => {
    vi.stubGlobal('fetch', route({
      '/status': ok({ statusInfo: { attributes: { '0001': 1 } } }),
      '/iaq-info': { code: 'F1014', message: 'Device offline' },
      '/supplies': ok({ suppliesList: [] }),
    }));
    const s = await makeClient().readState(device);
    expect(s.online).toBe(false);
    expect(s.aqGrade).toBeUndefined();
  });

  it('still returns power and mode when only iaq-info fails', async () => {
    vi.stubGlobal('fetch', route({
      '/status': ok({ statusInfo: { attributes: { '0001': 1, '0002': 1 } } }),
      '/iaq-info': { code: 'F1021', message: 'No permission' },
      '/supplies': ok({ suppliesList: [] }),
    }));
    const s = await makeClient().readState(device);
    expect(s).toMatchObject({ isOn: true, autoMode: true, online: true, aqGrade: undefined });
  });

  it('treats an HTTP 200 carrying a non-success code as a failure, not as empty state', async () => {
    // An empty state would look like a purifier that had turned itself off.
    vi.stubGlobal('fetch', route({
      '/status': { code: 'F1020', message: 'No permission' },
      '/iaq-info': ok({}), '/supplies': ok({ suppliesList: [] }),
    }));
    await expect(makeClient().readState(device)).rejects.toThrow(/F1020/);
  });

  it('recognises Coway\'s maintenance code', async () => {
    vi.stubGlobal('fetch', route({ '/status': { code: 'M1000', message: 'maintenance' } }));
    await expect(makeClient().readState(device)).rejects.toBeInstanceOf(ServerMaintenanceError);
  });

  it('rejects a command Coway answered with a non-success code', async () => {
    vi.stubGlobal('fetch', route({ '/control-status': { code: 'F1020', message: 'No permission' } }));
    await expect(makeClient().control(device, '0007', '2')).rejects.toThrow(/F1020/);
  });

  it('recognizes a device going offline during control', async () => {
    vi.stubGlobal('fetch', route({ '/control-status': { code: 'F1014' } }));
    await expect(makeClient().control(device, '0001', '1')).rejects.toBeInstanceOf(DeviceOfflineError);
  });

  it('stops when the device drops offline between connection and status', async () => {
    const fetch = route({ '/status': { code: 'F1014' } });
    vi.stubGlobal('fetch', fetch);
    expect((await makeClient().readState(device)).online).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects an empty status instead of confirming power off', async () => {
    vi.stubGlobal('fetch', route({ '/status': ok({ statusInfo: { attributes: {} } }) }));
    await expect(makeClient().readState(device)).rejects.toThrow(/power status/);
  });

  it('uses the region Coway reports for the purifier\'s place on every device request', async () => {
    const fetch = route({
      '/com/my-info': ok({ memberInfo: { countryCode: 'DE' } }),
      '/com/places': ok({ content: [{ placeId: 'P1', deviceCnt: 1, region: 'EUR' }] }),
      '/P1/devices': ok({ content: [{
        categoryName: '청정기', deviceSerial: 'S1', dvcNick: 'Bedroom', placeId: 'P1', modelCode: 'M', productModel: 'AP-1720G',
      }] }),
      '/status': ok({ statusInfo: { attributes: { '0001': 1 } } }),
      '/iaq-info': ok({}), '/supplies': ok({ suppliesList: [] }), '/control-status': ok({}),
    });
    vi.stubGlobal('fetch', fetch);
    const client = makeClient();
    const [found] = await client.listPurifiers();
    expect(found.region).toBe('EUR');
    fetch.mockClear();

    await client.readState(found);
    await client.control(found, '0001', '1');

    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([u]) => new URL(u).pathname.split('/').at(-1)))
      .toEqual(['connection', 'status', 'iaq-info', 'supplies', 'control-status']);
    for (const [, init] of calls) {
      expect((init.headers as Record<string, string>).region).toBe('EUR');
    }
    expect(new URL(calls[2][0]).searchParams.get('region')).toBe('EUR');
  });

  it('falls back to North America when a place reports no region', async () => {
    vi.stubGlobal('fetch', route({
      '/com/my-info': ok({ memberInfo: { countryCode: 'US' } }),
      '/com/places': ok({ content: [{ placeId: 'P1', deviceCnt: 1 }] }),
      '/P1/devices': ok({ content: [{ categoryName: '청정기', deviceSerial: 'S1', placeId: 'P1' }] }),
    }));
    expect((await makeClient().listPurifiers())[0].region).toBe('NUS');
  });

  it('sends only the control fields Coway documents', async () => {
    const fetch = route({ '/control-status': ok({}) });
    vi.stubGlobal('fetch', fetch);
    await makeClient().control(device, '0001', '1');
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ refreshFlag: false, attributes: { '0001': '1' } });
  });

  it('accepts a command Coway answered with S1000', async () => {
    vi.stubGlobal('fetch', route({ '/control-status': ok({ requestId: 'r1' }) }));
    await expect(makeClient().control(device, '0007', '2')).resolves.toBeUndefined();
  });

  it('never treats an incomplete discovery response as an empty account', async () => {
    vi.stubGlobal('fetch', route({ '/com/my-info': ok({}), '/com/places': ok({}) }));
    await expect(makeClient().listPurifiers()).rejects.toThrow(/places/);
  });

  it('lists places with the host\'s real time zone, since Coway may create a place from it', async () => {
    const fetch = route({
      '/com/my-info': ok({ memberInfo: { countryCode: 'US' } }),
      '/com/places': ok({ content: [] }),
    });
    vi.stubGlobal('fetch', fetch);
    await makeClient().listPurifiers();
    const places = fetch.mock.calls.map(([u]) => new URL(u)).find((u) => u.pathname.endsWith('/com/places'))!;
    expect(places.searchParams.get('timezoneId')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
});
