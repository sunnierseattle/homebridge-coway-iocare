import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../scripts/release-channel.sh', import.meta.url));

describe('release channels', () => {
  it.each([
    ['1.5.0', 'latest', 'false'],
    ['1.6.0-beta.0', 'beta', 'true'],
    ['1.6.0-beta.12', 'beta', 'true'],
    ['1.6.0', 'latest', 'false'],
  ])('routes %s to npm and GitHub', (version, tag, prerelease) => {
    const result = spawnSync('bash', [script, version], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`NPM_TAG=${tag}\nGH_PRERELEASE=${prerelease}\n`);
  });

  it.each(['1.6.0-rc.1', '1.6.0-beta', '1.6.0-beta.1.extra'])('rejects %s before publishing', (version) => {
    const result = spawnSync('bash', [script, version], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
  });
});
