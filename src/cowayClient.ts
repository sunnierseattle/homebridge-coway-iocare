import { usesRelativeSensor } from './models.js';
import type { DeviceFlow } from './cowayAuth.js';
import { CowayError, DeviceAccessError, DeviceOfflineError, ServerMaintenanceError } from './errors.js';
import {
  parsePurifierState, type FilterReading, type IaqInfo, type PurifierState,
} from './purifierState.js';
import {
  Attr,
  Endpoint,
  PURIFIER_CATEGORY,
  DEFAULT_REGION,
  REQUEST_TIMEOUT_MS,
  USER_AGENT,
} from './settings.js';

export interface PurifierDevice {
  deviceSerial: string;
  nickname: string;
  placeId: string;
  /** Coway's code for the place's region: NUS, EUR or GBR. */
  region: string;
  /** Short internal code (e.g. "02EUZ"). */
  modelCode: string;
  /** Marketing model, e.g. "AP-2015E". Shown in HomeKit's accessory details. */
  productModel: string;
}

/** Coway's JSON responses are deeply nested and loosely typed; we validate the
 *  handful of fields we actually read rather than modelling the whole schema. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

/** Retries after the first attempt, for server errors and dropped connections. */
const MAX_RETRIES = 2;
const RETRY_BASE_MS = 1_000;
/**
 * Filter life moves by days, so supplies need not be read on every poll. Short
 * enough that a filter reset on the unit shows within minutes: the status
 * endpoint carries no filter readings that could flag the change sooner.
 */
const SUPPLIES_TTL_MS = 10 * 60 * 1000;

/** Coway's envelope `code` for success; anything else carries no data. */
const OK = 'S1000';
/** Service under maintenance. */
const MAINTENANCE = 'M1000';
/** The device went offline, possibly during a read or command. */
const DEVICE_OFFLINE = 'F1014';
/** Supply states Coway says not to display a remaining life for. */
const HIDDEN_SUPPLY = new Set(['NONE', 'UNAVAILABLE']);

/** The host's IANA zone. Coway creates a default place from it for a user who has none. */
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class CowayClient {
  private readonly supplies = new Map<string, { at: number; readings: FilterReading[] }>();

  constructor(
    private readonly auth: Pick<DeviceFlow, 'accessToken'>,
    private readonly wait = sleep,
  ) {}

  private authHeaders(token: string, region: string): Record<string, string> {
    return {
      region,
      'content-type': 'application/json',
      accept: '*/*',
      authorization: `Bearer ${token}`,
      'accept-language': 'en-US,en;q=0.9',
      'user-agent': USER_AGENT,
    };
  }

  /**
   * fetch with a timeout, retrying server errors and dropped connections with
   * exponential backoff. A 4xx is Coway's answer, not a fault, so it returns.
   */
  private async request(url: URL | string, init: RequestInit = {}): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (res.status < 500 || attempt >= MAX_RETRIES) {
          return res;
        }
      } catch (err) {
        if (attempt >= MAX_RETRIES) {
          throw err;
        }
      }
      await this.wait(RETRY_BASE_MS * 2 ** attempt);
    }
  }

  /**
   * A request carrying the access token. Coway can revoke a token before its
   * stated expiry; on a 401, refresh it and try once more rather than failing
   * every call until the local expiry passes.
   */
  private async authedRequest(
    url: URL | string, init: (token: string) => RequestInit,
  ): Promise<Response> {
    const token = await this.auth.accessToken();
    const res = await this.request(url, init(token));
    if (res.status !== 401) {
      return res;
    }
    return this.request(url, init(await this.auth.accessToken(token)));
  }

  /**
   * A GET returning Coway's `{code, message, data}` envelope, whatever its code.
   * HTTP failures and maintenance throw; other codes are the caller's to read.
   */
  private async getEnvelope(url: URL | string, region: string): Promise<Json> {
    const res = await this.authedRequest(url, (token) => ({ headers: this.authHeaders(token, region) }));
    const body = (await res.json().catch(() => ({}))) as Json;
    if (body?.code === MAINTENANCE || (body?.data && 'maintainInfos' in (body.data as object))) {
      throw new ServerMaintenanceError('Coway servers are undergoing maintenance.');
    }
    if (res.status === 401) {
      const endpoint = new URL(url).pathname.split('/').at(-1);
      throw new DeviceAccessError(`Coway returned HTTP 401 for ${endpoint} after refresh (traceId ${body?.traceId ?? 'unavailable'}).`);
    }
    if (!res.ok) {
      throw new CowayError(`Coway returned ${res.status} for ${url}.`);
    }
    return body;
  }

  /**
   * A GET that must succeed. Coway answers some failures with HTTP 200 and a
   * non-success code, so the code is checked too: reading `data` regardless
   * would yield an empty state, which looks like a purifier that turned off.
   */
  private async getJson(url: URL | string, region: string): Promise<Json> {
    return this.requireSuccess(url, await this.getEnvelope(url, region));
  }

  private requireSuccess(url: URL | string, body: Json): Json {
    if (body.code !== undefined && body.code !== OK) {
      const path = new URL(url).pathname;
      throw new CowayError(`Coway answered ${body.code} (${body.message ?? 'no message'}) for ${path}.`);
    }
    return body;
  }

  // Discovery drives HomeKit accessory removal. Missing data is not a valid empty list.
  private async listContent(url: URL, region: string): Promise<Json[]> {
    const content = (await this.getJson(url, region)).data?.content;
    if (!Array.isArray(content)) {
      throw new CowayError(`Incomplete Coway list for ${url.pathname.split('/').at(-1)}.`);
    }
    return content;
  }

  /**
   * Every purifier across every "place" on the account. The account's region is
   * unknown until its places are read, and Coway answers these first two calls
   * whichever region they name, so they carry the default.
   */
  async listPurifiers(): Promise<PurifierDevice[]> {
    const info = await this.getJson(`${Endpoint.BASE}/com/my-info`, DEFAULT_REGION);
    const countryCode = (info.data as Json)?.memberInfo?.countryCode;

    const placesUrl = new URL(`${Endpoint.BASE}/com/places`);
    placesUrl.search = new URLSearchParams({
      countryCode: String(countryCode ?? 'US'),
      langCd: 'en',
      pageIndex: '1',
      pageSize: '20',
      timezoneId: timeZone(),
    }).toString();
    const places = await this.listContent(placesUrl, DEFAULT_REGION);

    const found: PurifierDevice[] = [];
    for (const place of places) {
      if (!place.deviceCnt) {
        continue;
      }
      const region = String(place.region || DEFAULT_REGION);
      const devicesUrl = new URL(`${Endpoint.BASE}/com/places/${place.placeId}/devices`);
      devicesUrl.search = new URLSearchParams({ pageIndex: '0', pageSize: '100' }).toString();
      const devices = await this.listContent(devicesUrl, region);

      for (const d of devices) {
        if (d.categoryName !== PURIFIER_CATEGORY) {
          continue;
        }
        found.push({
          deviceSerial: String(d.deviceSerial),
          nickname: String(d.dvcNick),
          placeId: String(d.placeId),
          region,
          modelCode: String(d.modelCode),
          productModel: String(d.productModel),
        });
      }
    }
    return found;
  }

  /** Offline units can still return a complete but stale status. */
  async readState(device: PurifierDevice): Promise<PurifierState> {
    const base = `${Endpoint.BASE}/com/devices/${device.deviceSerial}`;
    const offline = () => parsePurifierState({ status: {}, online: false });
    const read = async (path: string) => {
      const url = `${base}/${path}`;
      const body = await this.getEnvelope(url, device.region);
      return body.code === DEVICE_OFFLINE ? undefined : this.requireSuccess(url, body);
    };
    const connection = await read('connection');
    if (!connection) {
      return offline();
    }
    if (typeof connection.data?.isConnection !== 'boolean') {
      throw new CowayError('Missing Coway connection status.');
    }
    if (!connection.data.isConnection) {
      return offline();
    }

    const statusBody = await read('status');
    if (!statusBody) {
      return offline();
    }
    const status = statusBody.data?.statusInfo?.attributes;
    if (!['0', '1'].includes(String(status?.[Attr.POWER]))) {
      throw new CowayError('Missing Coway power status.');
    }
    const relative = usesRelativeSensor(device);
    const air = relative ? undefined : await this.readAirQuality(device);
    if (air?.online === false) {
      return offline();
    }
    return parsePurifierState({ status, relative, iaq: air?.iaq, online: true }, await this.fetchFilters(device));
  }

  private async readAirQuality(device: PurifierDevice): Promise<{ iaq?: IaqInfo; online: boolean }> {
    const url = new URL(`${Endpoint.BASE}/air/devices/${device.deviceSerial}/iaq-info`);
    url.search = new URLSearchParams({ region: device.region }).toString();
    try {
      const body = await this.getEnvelope(url, device.region);
      if (body.code === DEVICE_OFFLINE) {
        return { online: false };
      }
      return { iaq: body.code === OK ? (body.data as IaqInfo) : undefined, online: true };
    } catch (err) {
      if (err instanceof ServerMaintenanceError) {
        throw err;
      }
      return { online: true };
    }
  }

  /**
   * Filter life from Coway's supplies endpoint. Not every model populates it,
   * so a failure here is not fatal: the filters are reported as unknown.
   */
  async fetchFilters(device: PurifierDevice): Promise<FilterReading[]> {
    const cached = this.supplies.get(device.deviceSerial);
    if (cached && Date.now() - cached.at < SUPPLIES_TTL_MS) {
      return cached.readings;
    }
    const url = new URL(
      `${Endpoint.BASE}/com/places/${device.placeId}/devices/${device.deviceSerial}/supplies`,
    );
    // Coway's guide: always send these two, and never membershipType.
    url.search = new URLSearchParams({ membershipYn: 'N', langCd: 'en' }).toString();

    try {
      const body = await this.getJson(url, device.region);
      const list = (body.data?.suppliesList ?? []) as Json[];
      const readings = list
        .filter((f) => typeof f.filterRemain === 'number' && !HIDDEN_SUPPLY.has(String(f.filterRemainStatus)))
        .map((f) => ({
          name: String(f.supplyNm ?? ''),
          remainPct: Number(f.filterRemain),
        }));
      this.supplies.set(device.deviceSerial, { at: Date.now(), readings });
      return readings;
    } catch {
      return [];
    }
  }

  /** Send one control attribute. Coway accepts a single attribute per call. */
  async control(device: PurifierDevice, attribute: string, value: string): Promise<void> {
    const url = `${Endpoint.BASE}/com/places/${device.placeId}/devices/${device.deviceSerial}/control-status`;
    const res = await this.authedRequest(url, (token) => ({
      method: 'POST',
      headers: this.authHeaders(token, device.region),
      body: JSON.stringify({
        attributes: { [attribute]: value },
        refreshFlag: false,
      }),
    }));

    // Coway answers {code, message}; an older format carried header.error_code.
    // Either way an HTTP 200 alone does not mean the command was accepted.
    const body = (await res.json().catch(() => ({}))) as {
      code?: string; message?: string; header?: { error_code?: string; error_text?: string };
    };
    const code = body.header?.error_code || (body.code !== undefined && body.code !== OK ? body.code : undefined);
    if (code === DEVICE_OFFLINE) {
      throw new DeviceOfflineError('Coway reports the device offline (F1014).');
    }
    if (!res.ok || code) {
      const detail = body.header?.error_text ?? body.message ?? '';
      throw new CowayError(
        `Coway rejected ${attribute}=${value} for ${device.nickname}` +
          (code ? `: ${code} ${detail}`.trimEnd() : ` (HTTP ${res.status})`),
      );
    }
  }
}
