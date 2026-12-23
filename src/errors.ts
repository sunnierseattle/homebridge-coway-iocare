/** Base class for every error this plugin raises deliberately. */
export class CowayError extends Error {}

/** Coway ID needs user action or returned an unusable session. */
export class CowayAuthError extends CowayError {}

/** The device API still rejected the request after a token refresh. */
export class DeviceAccessError extends CowayError {}

/** Coway's servers are in a maintenance window. */
export class ServerMaintenanceError extends CowayError {}

export class DeviceOfflineError extends CowayError {}
