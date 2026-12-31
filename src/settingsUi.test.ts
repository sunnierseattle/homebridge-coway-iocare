import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../homebridge-ui/public/index.html', import.meta.url), 'utf8');
const script = html.split('<script>')[1].split('</script>')[0];

async function openSettings(blocks: Record<string, unknown>[], response: Record<string, unknown> = { state: 'required' }) {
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
    request: vi.fn().mockResolvedValue(response),
  };
  await runInNewContext(script, { window: { homebridge }, document, setTimeout: vi.fn() });
  expect(homebridge.showSchemaForm).toHaveBeenCalled();
  expect(homebridge.request).toHaveBeenCalledWith('/check');
  return { saved: JSON.parse(JSON.stringify(blocks)), elements };
}

describe('Homebridge sign-in instructions', () => {
  it('opens the filled-in link, and offers the plain link and code as a fallback', async () => {
    const { elements } = await openSettings([], {
      state: 'pending', url: 'https://id.coway.com/approve?user_code=ABCD', plainUrl: 'https://id.coway.com/approve',
      code: 'ABCD', qr: 'data:image/png;base64,AA', retryMs: 5000,
    });
    expect(elements.get('approve')!.href).toBe('https://id.coway.com/approve?user_code=ABCD');
    expect(elements.get('approve-plain')!.href).toBe('https://id.coway.com/approve');
    expect(elements.get('coway-code')!.textContent).toBe('ABCD');
    expect(elements.get('message')!.textContent).toMatch(/check that the code matches/i);
    expect(html).toMatch(/id="approve-plain"/);
  });
});

describe('Homebridge settings migration', () => {
  it('offers a platform block for fresh installations', async () => {
    expect((await openSettings([])).saved).toEqual([{ platform: 'CowayAirmega', name: 'Coway Airmega' }]);
  });

  it('clears old login fields on save while preserving the bridge and accessory settings', async () => {
    const keep = { platform: 'CowayAirmega', name: 'Bedroom', _bridge: { port: 54321 }, exposeLight: true };
    const { saved } = await openSettings([{
      ...keep, username: 'old', password: 'old', skipPasswordChange: true, pollIntervalSeconds: 30,
    }]);
    expect(saved).toEqual([keep]);
  });
});
