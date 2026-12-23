import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils';

import { DeviceFlow } from '../dist/cowayAuth.js';
import { panelRequest } from '../dist/signInPanel.js';

class CowaySettings extends HomebridgePluginUiServer {
  constructor() {
    super();
    const auth = new DeviceFlow(this.homebridgeStoragePath);
    for (const action of ['check', 'start', 'signOut']) {
      this.onRequest('/' + action, () => panelRequest(auth, action));
    }
    this.ready();
  }
}

new CowaySettings();
