import QRCode from 'qrcode';

import type { DeviceFlow } from './cowayAuth.js';

export async function panelRequest(auth: Pick<DeviceFlow, 'status' | 'signOut'>, action: 'start' | 'check' | 'signOut') {
  try {
    if (action === 'signOut') {
      await auth.signOut();
      return { state: 'signedOut' };
    }
    const status = await auth.status(action);
    if (status.state === 'pending') {
      return { ...status, qr: await QRCode.toDataURL(status.url, { width: 280 }) };
    }
    return status;
  } catch {
    // OAuth errors may include response bodies. Never serialize them over UI IPC.
    return { state: 'error' };
  }
}
