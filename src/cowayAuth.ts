import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as oauth from 'oauth4webapi';
import lockfile from 'proper-lockfile';
import writeAtomic from 'write-file-atomic';

import { CowayAuthError } from './errors.js';
import { PLUGIN_NAME, REQUEST_TIMEOUT_MS, TOKEN_REFRESH_MARGIN_MS } from './settings.js';

// Public client issued for this plugin. Endpoints from Coway ID discovery.
const client = { client_id: 'ha-plugin-snst-prd-HviqmJQ0' };
const issuer = 'https://id.coway.com';
const base = issuer + '/r2/authorization/oidc';
const server = {
  issuer, device_authorization_endpoint: base + '/device_authorization',
  token_endpoint: base + '/token', revocation_endpoint: base + '/token/revoke',
};
const options = () => ({ signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

type Idle = 'required' | 'denied' | 'expired' | 'signedOut';
type Tokens = { accessToken: string; refreshToken: string; expiresAt: number };
type Challenge = { deviceCode: string; code: string; url: string; plainUrl?: string; expiresAt: number; intervalMs: number; nextPoll: number };
type Session = { deviceId: string } & ({ state: Idle } | { state: 'pending'; grant: Challenge } | { state: 'connected'; sessionId: string; tokens: Tokens });
type Waiting = { state: Idle } | { state: 'pending'; code: string; url: string; plainUrl: string; retryMs: number };
type SignInStatus = Waiting | { state: 'connected' };
type BridgeStatus = Waiting | { state: 'connected'; sessionId: string };

function connected(deviceId: string, response: oauth.TokenEndpointResponse, previous?: Extract<Session, { state: 'connected' }>): Session {
  const refreshToken = response.refresh_token ?? previous?.tokens.refreshToken;
  if (!refreshToken || !response.expires_in) {
    throw new CowayAuthError('Coway did not return a renewable session.');
  }
  return {
    state: 'connected', deviceId, sessionId: previous?.sessionId ?? randomUUID(),
    tokens: { accessToken: response.access_token, refreshToken, expiresAt: Date.now() + response.expires_in * 1000 },
  };
}

async function begin(deviceId: string): Promise<Session> {
  const res = await oauth.deviceAuthorizationRequest(server, client, oauth.None(), {
    scope: 'openid offline_access device', device_id: deviceId, device_name: 'Homebridge Coway',
  }, options());
  const data = await oauth.processDeviceAuthorizationResponse(server, client, res);
  // Until late December 2026, Agree failed as "expired" on the filled-in link
  // in a browser already signed in to Coway. The plain link is the fallback.
  const plainUrl = data.verification_uri;
  const url = data.verification_uri_complete ?? plainUrl;
  if ([url, plainUrl].some((link) => new URL(link).origin !== issuer)) {
    throw new CowayAuthError('Unexpected Coway verification site.');
  }
  const intervalMs = (data.interval ?? 5) * 1000;
  return {
    state: 'pending', deviceId,
    grant: {
      deviceCode: data.device_code, code: data.user_code, url, plainUrl,
      expiresAt: Date.now() + data.expires_in * 1000, intervalMs, nextPoll: Date.now() + intervalMs,
    },
  };
}

async function poll(deviceId: string, grant: Challenge): Promise<Session> {
  try {
    const res = await oauth.deviceCodeGrantRequest(server, client, oauth.None(), grant.deviceCode, options());
    return connected(deviceId, await oauth.processDeviceCodeResponse(server, client, res));
  } catch (error) {
    if (!(error instanceof oauth.ResponseBodyError)) {
      throw error;
    }
    switch (error.error) {
    case 'access_denied': return { state: 'denied', deviceId };
    case 'expired_token': return { state: 'expired', deviceId };
    case 'slow_down': grant.intervalMs += 5000; break;
    case 'authorization_pending': break;
    default: throw new CowayAuthError('Coway could not approve this sign-in.');
    }
    grant.nextPoll = Date.now() + grant.intervalMs;
    return { state: 'pending', deviceId, grant };
  }
}

/** The settings server and bridge are separate processes. Serialize changes
 * across both so they share one challenge and sign-out wins over refresh. */
export class DeviceFlow {
  private readonly dir: string;
  private readonly file: string;

  constructor(storagePath: string) {
    this.dir = join(storagePath, PLUGIN_NAME);
    this.file = join(this.dir, 'session.json');
  }

  private async read(): Promise<Session> {
    try {
      return JSON.parse(await readFile(this.file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      return { state: 'required', deviceId: randomUUID() };
    }
  }

  private async update(change: (current: Session) => Promise<Session>): Promise<Session> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const unlock = await lockfile.lock(this.dir, {
      retries: { retries: 12, minTimeout: 50, maxTimeout: 2000 }, stale: 30000,
    });
    try {
      const current = await this.read();
      const next = await change(current);
      if (next !== current) {
        await writeAtomic(this.file, JSON.stringify(next), { mode: 0o600 });
      }
      return next;
    } finally {
      await unlock();
    }
  }

  async status(action: 'bridge' | 'launch'): Promise<BridgeStatus>;
  async status(action?: 'check' | 'start'): Promise<SignInStatus>;
  async status(action: 'check' | 'start' | 'bridge' | 'launch' = 'check'): Promise<SignInStatus | BridgeStatus> {
    const session = await this.update(async (s) => {
      if (s.state === 'connected') {
        return s;
      }
      if (s.state === 'pending') {
        if (Date.now() >= s.grant.expiresAt) {
          return action === 'launch' || action === 'start' ? begin(s.deviceId) : { state: 'expired', deviceId: s.deviceId };
        }
        return Date.now() >= s.grant.nextPoll ? poll(s.deviceId, s.grant) : s;
      }
      if (action === 'start' || (action === 'launch' && s.state !== 'signedOut')
        || (action === 'bridge' && s.state === 'required')) {
        return begin(s.deviceId);
      }
      return s;
    });
    if (session.state === 'connected') {
      return action === 'bridge' || action === 'launch'
        ? { state: 'connected', sessionId: session.sessionId }
        : { state: 'connected' };
    }
    if (session.state !== 'pending') {
      return { state: session.state };
    }
    // 1.6.0 saved only the plain link, as url.
    const { code, url, plainUrl = url, nextPoll, expiresAt } = session.grant;
    return { state: 'pending', code, url, plainUrl, retryMs: Math.max(250, Math.min(nextPoll, expiresAt) - Date.now()) };
  }

  async accessToken(rejected?: string, sessionId?: string): Promise<string> {
    // An accessory from a previous account must never use a new account's token.
    const checkSession = (s: Session) => {
      if (s.state === 'connected' && sessionId && s.sessionId !== sessionId) {
        throw new CowayAuthError('Coway sign-in changed. Waiting for rediscovery.');
      }
    };
    const usable = (s: Session) => s.state === 'connected' && s.tokens.accessToken !== rejected
      && s.tokens.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS;
    let session = await this.read();
    checkSession(session);
    if (session.state === 'connected' && !usable(session)) {
      session = await this.update(async (s) => {
        checkSession(s);
        if (s.state !== 'connected' || usable(s)) {
          return s;
        }
        const refresh = s.tokens.refreshToken;
        try {
          const res = await oauth.refreshTokenGrantRequest(server, client, oauth.None(), refresh, options());
          return connected(s.deviceId, await oauth.processRefreshTokenResponse(server, client, res), s);
        } catch (error) {
          if (error instanceof oauth.ResponseBodyError && error.error === 'invalid_grant') {
            return { state: 'required', deviceId: s.deviceId };
          }
          throw error;
        }
      });
    }
    if (session.state !== 'connected') {
      throw new CowayAuthError('Sign in again in the Coway Airmega plugin settings.');
    }
    return session.tokens.accessToken;
  }

  async signOut(): Promise<void> {
    await this.update(async (s) => {
      if (s.state === 'connected') {
        const res = await oauth.revocationRequest(server, client, oauth.None(), s.tokens.refreshToken, {
          ...options(), additionalParameters: { token_type_hint: 'refresh_token' },
        });
        await oauth.processRevocationResponse(res);
      }
      return { state: 'signedOut', deviceId: s.deviceId };
    });
  }
}
