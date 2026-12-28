import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];

async function openSettings(blocks: Record<string, unknown>[]) {
  const elements = new Map<string, Record<string, unknown>>();
  const document = {
    getElementById(id: string) {
      if (!elements.has(id)) {
        elements.set(id, { removeAttribute: vi.fn() });
      }
      return elements.get(id)!;
    },
  };
  const homebridge = {
    getPluginConfig: async () => structuredClone(blocks),
    // Config UI X merges each incoming block into the old one before saving JSON.
    updatePluginConfig: async (incoming: typeof blocks) => {
      structuredClone(incoming).forEach((block, index) => Object.assign(blocks[index] ??= {}, block));
    },
    showSchemaForm: vi.fn(), hideSpinner: vi.fn(),
    request: vi.fn().mockResolvedValue({ state: 'required' }),
  };
  await runInNewContext(script, { window: { homebridge }, document });
  expect(homebridge.showSchemaForm).toHaveBeenCalled();
  expect(homebridge.request).toHaveBeenCalledWith('/check');
  return JSON.parse(JSON.stringify(blocks));
}

describe('Homebridge sign-in instructions', () => {
  it('asks for the code to be typed in, and says what to do if Coway calls it expired', () => {
    const pending = script.match(/pending: '(.*)'/)![1];
    expect(pending).toMatch(/enter (this|the) code/i);
    expect(pending).toMatch(/expired, open Coway ID again/i);
  });
});

describe('Homebridge settings migration', () => {
  it('offers a platform block for fresh installations', async () => {
    expect(await openSettings([])).toEqual([{ platform: 'CowayAirmega', name: 'Coway Airmega' }]);
  });

  it('clears old login fields on save while preserving the bridge and accessory settings', async () => {
    const keep = { platform: 'CowayAirmega', name: 'Bedroom', _bridge: { port: 54321 }, exposeLight: true };
    expect(await openSettings([{
      ...keep, username: 'old', password: 'old', skipPasswordChange: true, pollIntervalSeconds: 30,
    }])).toEqual([keep]);
  });
});
