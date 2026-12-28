/** Platform name as it appears in the Homebridge config.json `platform` field. */
export const PLATFORM_NAME = 'CowayAirmega';

/** npm package name; must match package.json `name`. */
export const PLUGIN_NAME = 'homebridge-coway-iocare';

/** Coway IoCare endpoints. */
export const Endpoint = {
  /** Coway's documented device API. The iocare2.coway.com webview and its
   *  /api/proxy are not an API, and Coway asks integrations not to use them. */
  BASE: 'https://iocare.iotsvc.coway.com/api/v1',
} as const;

/** Coway requires a region header on every API request (400 F1016 without it).
 *  Each place reports its own: NUS (North America), EUR or GBR. This one is for
 *  requests made before the places are known. */
export const DEFAULT_REGION = 'NUS';

export const USER_AGENT = PLUGIN_NAME;

/** Coway marks purifiers with this Korean category name ("air purifier"). */
export const PURIFIER_CATEGORY = '청정기';

/**
 * Device control attribute codes used by the IoCare `control-status` endpoint.
 * These double as the keys of the status payload, so a write and a read of the
 * same concept share a code.
 */
export const Attr = {
  POWER: '0001',
  MODE: '0002',
  FAN_SPEED: '0003',
  LIGHT: '0007',
  TIMER: '0008',
  SENSITIVITY: '000A',
  LOCK: '0024',
} as const;

/** Values for the MODE attribute. */
export const Mode = {
  AUTO: '1',
  NIGHT: '2',
  RAPID: '5',
  ECO: '6',
} as const;

/** Access tokens are valid for one hour; refresh with this much margin left. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** Every Coway request, login included. A hung connection would otherwise stall the poll loop indefinitely. */
export const REQUEST_TIMEOUT_MS = 15_000;

/** Coway permits at most one poll per device per minute. */
export const POLL_INTERVAL_MS = 60_000;

/** Ceiling for the backoff between failed device discoveries at startup. */
export const MAX_DISCOVERY_RETRY_S = 15 * 60;
