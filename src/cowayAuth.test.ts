import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceFlow } from './cowayAuth.js';
import { PLUGIN_NAME } from './settings.js';

const challenge = {
  device_code: 'private-code', user_code: 'ABCD-EFGH', interval: 5, expires_in: 600,
  verification_uri: 'https://id.coway.com/approve', verification_uri_complete: 'https://id.coway.com/approve?code=ABCD-EFGH',
};
const token = { access_token: 'access', refresh_token: 'refresh', token_type: 'Bearer', expires_in: 3600 };
const reply = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (error: string) => reply({ error }, 400);

describe('Coway ID device authorization', () => {
  let root: string;
  let auth: DeviceFlow;
  const http = vi.fn();
  const advance = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  beforeEach(async () => {
    // Lock staleness compares Date.now() to real filesystem mtimes. Advance
    // from the past so a fresh concurrent lock never looks an hour old.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 7200_000 });
    root = await mkdtemp(join(tmpdir(), 'coway-test-'));
    auth = new DeviceFlow(root);
    vi.stubGlobal('fetch', http.mockReset());
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  });
  async function connect() {
    http.mockResolvedValueOnce(reply(challenge)).mockResolvedValueOnce(reply(token));
    await auth.status('start');
    advance(5);
    expect(await auth.status()).toEqual({ state: 'connected' });
  }

  it('shares a challenge between UI and bridge without leaking device codes or tokens', async () => {
    http.mockResolvedValueOnce(reply(challenge));
    const ui = new DeviceFlow(root);
    const status = await auth.status('bridge');
    expect(status).toMatchObject({
      state: 'pending', code: challenge.user_code,
      url: challenge.verification_uri_complete, plainUrl: challenge.verification_uri,
    });
    expect(JSON.stringify(status)).not.toContain(challenge.device_code);
    expect(await ui.status('start')).toEqual(status);
    expect(http).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(http.mock.calls[0][1].body)).toMatchObject({
      scope: 'openid offline_access device', device_id: expect.any(String), client_id: expect.stringContaining('-prd-'),
    });
    advance(5);
    http.mockResolvedValueOnce(fail('authorization_pending')).mockResolvedValueOnce(fail('slow_down'));
    await ui.status();
    advance(5);
    await auth.status('bridge');
    advance(9);
    await ui.status();
    expect(http).toHaveBeenCalledTimes(3);
    advance(1);
    http.mockResolvedValueOnce(reply(token));
    expect(await ui.status()).toEqual({ state: 'connected' });
    expect(await auth.accessToken()).toBe('access');
    expect(http.mock.calls[1][1].body.get('device_code')).toBe(challenge.device_code);
  });

  it('uses the plain link when Coway sends no filled-in one', async () => {
    http.mockResolvedValueOnce(reply({ ...challenge, verification_uri_complete: undefined }));
    expect(await auth.status('start')).toMatchObject({ url: challenge.verification_uri, plainUrl: challenge.verification_uri });
  });

  it('keeps a code requested by 1.6.0, which saved only the plain link', async () => {
    http.mockResolvedValueOnce(reply(challenge));
    await auth.status('start');
    const file = join(root, PLUGIN_NAME, 'session.json');
    const saved = JSON.parse(await readFile(file, 'utf8'));
    saved.grant.url = challenge.verification_uri;
    delete saved.grant.plainUrl;
    await writeFile(file, JSON.stringify(saved));
    expect(await auth.status()).toMatchObject({
      code: challenge.user_code, url: challenge.verification_uri, plainUrl: challenge.verification_uri,
    });
  });

  it.each(['verification_uri', 'verification_uri_complete'])('rejects a %s on another site', async (field) => {
    http.mockResolvedValueOnce(reply({ ...challenge, [field]: 'https://example.com/approve' }));
    await expect(auth.status('start')).rejects.toThrow(/verification site/i);
  });

  it('keeps a private, durable session and coalesces concurrent refresh across instances', async () => {
    await connect();
    const file = join(root, PLUGIN_NAME, 'session.json');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const restarted = new DeviceFlow(root);
    expect(await restarted.accessToken()).toBe('access');
    advance(3599);
    http.mockResolvedValueOnce(reply({ ...token, access_token: 'fresh', refresh_token: undefined }));
    expect(await Promise.all([auth.accessToken(), restarted.accessToken()])).toEqual(['fresh', 'fresh']);
    expect(http).toHaveBeenCalledTimes(3);
    expect(http.mock.calls[2][1].body.get('grant_type')).toBe('refresh_token');
    expect(JSON.parse(await readFile(file, 'utf8')).tokens.refreshToken).toBe('refresh');
    expect(await restarted.accessToken('access')).toBe('fresh');
  });

  it('binds requests to a sign-in across refresh and rejects old handlers after a new approval', async () => {
    await connect();
    const first = await auth.status('bridge');
    if (first.state !== 'connected') {
      throw new Error('Expected approval');
    }
    expect(first.sessionId).toBeTruthy();
    http.mockResolvedValueOnce(reply({ ...token, access_token: 'next' }));
    await auth.accessToken('access', first.sessionId);
    expect(await auth.status('bridge')).toEqual(first);
    http.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await auth.signOut();
    await connect();
    await expect(auth.accessToken(undefined, first.sessionId)).rejects.toThrow(/sign.in/i);
  });

  it('keeps tokens on transient failure and prompts again on invalid_grant', async () => {
    await connect();
    http.mockRejectedValueOnce(new Error('network failure')).mockResolvedValueOnce(fail('invalid_grant'));
    await expect(auth.accessToken('access')).rejects.toThrow();
    expect(await auth.status()).toEqual({ state: 'connected' });
    await expect(auth.accessToken('access')).rejects.toThrow(/sign in/i);
    await expect(auth.accessToken()).rejects.toThrow(/sign in/i);
    http.mockResolvedValueOnce(reply(challenge));
    expect((await auth.status('bridge')).state).toBe('pending');
  });

  it.each(['access_denied', 'expired_token'])('stops requesting codes after %s until asked', async (error) => {
    http.mockResolvedValueOnce(reply(challenge)).mockResolvedValueOnce(fail(error));
    await auth.status('start');
    advance(5);
    expect((await auth.status()).state).toBe(error === 'access_denied' ? 'denied' : 'expired');
    await auth.status('bridge');
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('allows a headless restart to request a new code after expiry, without automatic renewal', async () => {
    http.mockResolvedValueOnce(reply(challenge)).mockResolvedValueOnce(reply({ ...challenge, user_code: 'FRESH' }));
    await auth.status('bridge');
    advance(601);
    expect((await auth.status('bridge')).state).toBe('expired');
    expect((await auth.status('bridge')).state).toBe('expired');
    expect(await new DeviceFlow(root).status('launch')).toMatchObject({ state: 'pending', code: 'FRESH' });
  });

  it('expires locally without another token request', async () => {
    http.mockResolvedValueOnce(reply(challenge));
    await auth.status('start');
    advance(600);
    expect((await auth.status()).state).toBe('expired');
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('revokes on sign out, stays signed out and retains the installation ID', async () => {
    await connect();
    http.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await new DeviceFlow(root).signOut();
    expect(http.mock.calls[2][1].body.get('token')).toBe('refresh');
    expect((await auth.status('bridge')).state).toBe('signedOut');
    await expect(auth.accessToken()).rejects.toThrow(/sign in/i);
    http.mockResolvedValueOnce(reply(challenge));
    await auth.status('start');
    expect(http.mock.calls[3][1].body.get('device_id')).toBe(http.mock.calls[0][1].body.get('device_id'));
  });

  it('keeps the session available for a retry if revocation fails', async () => {
    await connect();
    http.mockResolvedValueOnce(reply({}, 503));
    await expect(auth.signOut()).rejects.toThrow();
    expect(await auth.accessToken()).toBe('access');
  });
});
