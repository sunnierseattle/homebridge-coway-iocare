import { describe, expect, it, vi } from 'vitest';

import { panelRequest } from './signInPanel.js';

describe('Homebridge sign-in panel', () => {
  it('generates a local QR image only while awaiting approval', async () => {
    const prompt = { state: 'pending', url: 'https://id.coway.com/approve', code: 'ABCD', retryMs: 5000 };
    const auth = { status: vi.fn().mockResolvedValueOnce(prompt).mockResolvedValueOnce({ state: 'connected' }), signOut: vi.fn() };
    expect(await panelRequest(auth, 'start')).toMatchObject({ ...prompt, qr: expect.stringMatching(/^data:image\/png;base64,/) });
    expect(auth.status).toHaveBeenCalledWith('start');
    expect(await panelRequest(auth, 'check')).toEqual({ state: 'connected' });
  });

  it('does not expose protocol errors or report failed revocation as success', async () => {
    const auth = { status: vi.fn(), signOut: vi.fn().mockRejectedValueOnce(new Error('sensitive')) };
    expect(await panelRequest(auth, 'signOut')).toEqual({ state: 'error' });
    expect(await panelRequest(auth, 'signOut')).toEqual({ state: 'signedOut' });
  });
});
