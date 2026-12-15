import {
  login as defaultLogin, refresh as defaultRefresh, type LoginOptions, type Tokens,
} from './cowayAuth.js';
import {
  CowayAuthError, CowayError, PasswordExpiredError, RateLimitedError, ServerMaintenanceError,
} from './errors.js';
import {
  parsePurifierState, type FilterReading, type IaqInfo, type PurifierState,
} from './purifierState.js';
import {
  Endpoint,
  PURIFIER_CATEGORY,
  REGION,
  REQUEST_TIMEOUT_MS,
  TOKEN_REFRESH_MARGIN_MS,
  USER_AGENT,
} from './settings.js';

export interface PurifierDevice {
  deviceSerial: string;
  nickname: string;
  placeId: string;
  /** Short internal code (e.g. "02EUZ"). */
  modelCode: string;
  /** Marketing model, e.g. "AP-2015E". Shown in HomeKit's accessory details. */
  productModel: string;
}

/** Coway's JSON responses are deeply nested and loosely typed; we validate the
 *  handful of fields we actually read rather than modelling the whole schema. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

interface ClientDeps {
  login: (u: string, p: string, options: LoginOptions) => Promise<Tokens>;
  refresh: (t: string) => Promise<Tokens>;
  sleep: (ms: number) => Promise<void>;
}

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
/** iaq-info's answer for a device that is offline. */
const DEVICE_OFFLINE = 'F1014';
/** Supply states Coway says not to display a remaining life for. */
const HIDDEN_SUPPLY = new Set(['NONE', 'UNAVAILABLE']);

/** The host's IANA zone. Coway creates a default place from it for a user who has none. */
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Talks to Coway IoCare, holding one token pair across the plugin's lifetime. */
export class CowayClient {
  private tokens?: Tokens;
  /** In-flight auth, so concurrent accessors share one login instead of racing. */
  private pending?: Promise<string>;
  /**
   * Set once Coway rate-limits us or rejects the credentials. Either way another
   * login cannot succeed until the user acts, and every failed attempt counts
   * towards Coway's 24-hour lockout, so stop until Homebridge restarts.
   */
  private blocked?: Error;
  private readonly deps: ClientDeps;
  private readonly supplies = new Map<string, { at: number; readings: FilterReading[] }>();

  constructor(
    private readonly username: string,
    private readonly password: string,
    deps?: Partial<ClientDeps>,
    private readonly loginOptions: LoginOptions = {},
  ) {
    this.deps = { login: defaultLogin, refresh: defaultRefresh, sleep, ...deps };
  }

  /** Return a usable access token, logging in or refreshing only when needed. */
  async accessToken(): Promise<string> {
    if (this.blocked) {
      throw this.blocked;
    }

    const current = this.tokens;
    if (current && current.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
      return current.accessToken;
    }
    if (this.pending) {
      return this.pending;
    }

    this.pending = this.authenticate(current).finally(() => {
      this.pending = undefined; 
    });
    return this.pending;
  }

  private async authenticate(current: Tokens | undefined): Promise<string> {
    try {
      // A live refresh token is cheaper than a fresh login, and Coway counts
      // logins towards the threshold that triggers a 24-hour block.
      if (current) {
        try {
          this.tokens = await this.deps.refresh(current.refreshToken);
          return this.tokens.accessToken;
        } catch {
          this.tokens = undefined;
        }
      }
      this.tokens = await this.deps.login(this.username, this.password, this.loginOptions);
      return this.tokens.accessToken;
    } catch (err) {
      if (err instanceof RateLimitedError || err instanceof CowayAuthError
        || err instanceof PasswordExpiredError) {
        this.blocked = err;
      }
      throw err;
    }
  }

  private authHeaders(token: string): Record<string, string> {
    return {
      region: REGION,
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
      await this.deps.sleep(RETRY_BASE_MS * 2 ** attempt);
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
    const res = await this.request(url, init(await this.accessToken()));
    if (res.status !== 401) {
      return res;
    }
    if (this.tokens) {
      this.tokens = { ...this.tokens, expiresAt: 0 };
    }
    return this.request(url, init(await this.accessToken()));
  }

  /**
   * A GET returning Coway's `{code, message, data}` envelope, whatever its code.
   * HTTP failures and maintenance throw; other codes are the caller's to read.
   */
  private async getEnvelope(url: URL | string): Promise<Json> {
    const res = await this.authedRequest(url, (token) => ({ headers: this.authHeaders(token) }));
    const body = (await res.json().catch(() => ({}))) as Json;
    if (body?.code === MAINTENANCE || (body?.data && 'maintainInfos' in (body.data as object))) {
      throw new ServerMaintenanceError('Coway servers are undergoing maintenance.');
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
  private async getJson(url: URL | string): Promise<Json> {
    const body = await this.getEnvelope(url);
    if (body.code !== undefined && body.code !== OK) {
      const path = new URL(url).pathname;
      throw new CowayError(`Coway answered ${body.code} (${body.message ?? 'no message'}) for ${path}.`);
    }
    return body;
  }

  /** Every purifier across every "place" on the account. */
  async listPurifiers(): Promise<PurifierDevice[]> {
    const info = await this.getJson(`${Endpoint.BASE}/com/my-info`);
    const countryCode = (info.data as Json)?.memberInfo?.countryCode;

    const placesUrl = new URL(`${Endpoint.BASE}/com/places`);
    placesUrl.search = new URLSearchParams({
      countryCode: String(countryCode ?? 'US'),
      langCd: 'en',
      pageIndex: '1',
      pageSize: '20',
      timezoneId: timeZone(),
    }).toString();
    const places = ((await this.getJson(placesUrl)).data?.content ?? []) as Json[];

    const found: PurifierDevice[] = [];
    for (const place of places) {
      if (!place.deviceCnt) {
        continue;
      }
      const devicesUrl = new URL(`${Endpoint.BASE}/com/places/${place.placeId}/devices`);
      devicesUrl.search = new URLSearchParams({ pageIndex: '0', pageSize: '100' }).toString();
      const devices = ((await this.getJson(devicesUrl)).data?.content ?? []) as Json[];

      for (const d of devices) {
        if (d.categoryName !== PURIFIER_CATEGORY) {
          continue;
        }
        found.push({
          deviceSerial: String(d.deviceSerial),
          nickname: String(d.dvcNick),
          placeId: String(d.placeId),
          modelCode: String(d.modelCode),
          productModel: String(d.productModel),
        });
      }
    }
    return found;
  }

  /**
   * Read live state from Coway's JSON API: the status attributes, then air
   * quality and filter life. Only the status read is required; the other two
   * fill in what they can.
   */
  async readState(device: PurifierDevice): Promise<PurifierState> {
    const statusBody = await this.getJson(`${Endpoint.BASE}/com/devices/${device.deviceSerial}/status`);
    const status = (statusBody.data?.statusInfo?.attributes ?? {}) as Record<string, number | string>;

    const { iaq, online } = await this.readAirQuality(device);
    return parsePurifierState({ status, iaq, online }, await this.fetchFilters(device));
  }

  /**
   * Air quality, which is also where Coway says a device is offline. Any other
   * failure leaves air quality unknown rather than failing the whole read.
   */
  private async readAirQuality(device: PurifierDevice): Promise<{ iaq?: IaqInfo; online: boolean }> {
    const url = new URL(`${Endpoint.BASE}/air/devices/${device.deviceSerial}/iaq-info`);
    url.search = new URLSearchParams({ region: REGION }).toString();
    try {
      const body = await this.getEnvelope(url);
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
      const body = await this.getJson(url);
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
      headers: this.authHeaders(token),
      body: JSON.stringify({
        attributes: { [attribute]: value },
        isMultiControl: false,
        refreshFlag: false,
      }),
    }));

    // Coway answers {code, message}; an older format carried header.error_code.
    // Either way an HTTP 200 alone does not mean the command was accepted.
    const body = (await res.json().catch(() => ({}))) as {
      code?: string; message?: string; header?: { error_code?: string; error_text?: string };
    };
    const code = body.header?.error_code || (body.code !== undefined && body.code !== OK ? body.code : undefined);
    if (!res.ok || code) {
      const detail = body.header?.error_text ?? body.message ?? '';
      throw new CowayError(
        `Coway rejected ${attribute}=${value} for ${device.nickname}` +
          (code ? `: ${code} ${detail}`.trimEnd() : ` (HTTP ${res.status})`),
      );
    }
  }
}
