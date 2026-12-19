// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'path';

import {
  beforeEach, describe, expect, it, vi,
} from 'vitest';

const { spawnFile } = vi.hoisted(() => ({
  spawnFile: vi.fn<
    (command: string, args: string[], options?: { cwd?: string; env?: Record<string, string>; stdio?: string }) => Promise<{ stdout: string; stderr: string }>
  >(() => Promise.resolve({ stdout: '', stderr: '' })),
}));

vi.mock('electron', () => ({ default: { session: { defaultSession: { clearCache: vi.fn() } } } }));
vi.mock('@pkg/utils/childProcess', () => ({ spawnFile }));
vi.mock('@pkg/utils/logging', () => {
  const log = {
    log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
  };

  return { default: { extensions: log } };
});
vi.mock('@pkg/utils/paths', () => ({
  default: {
    extensionRoot: '/tmp/sulla-ext-root',
    resources:     '/res',
    integration:   '/int',
  },
}));
vi.mock('@pkg/utils/sullaLog', () => ({ sullaLog: vi.fn() }));
vi.mock('@pkg/main/mainEvents', () => ({ default: { emit: vi.fn() } }));

import { RecipeExtensionImpl } from './recipeExtension';

import { SullaDockerEnvironment } from '@pkg/utils/SullaDockerEnvironment';

import type { MarketplaceEntry } from './marketplaceData';

class TestableRecipeExtension extends RecipeExtensionImpl {
  getSpawnEnv(): Record<string, string> {
    return this.spawnEnv;
  }

  getComposeSpawnEnv(): Record<string, string> {
    return this.composeSpawnEnv;
  }

  execDockerCommand(args: string[]): Promise<string> {
    return this.runDockerCommand(args);
  }
}

function catalogEntry(slug: string): MarketplaceEntry {
  return { slug, version: '1.0.0' } as unknown as MarketplaceEntry;
}

describe('RecipeExtensionImpl Docker environment pinning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Story: Jonathon's recipe extension commands always target Sulla's VM Docker socket instead of OrbStack or Docker Desktop
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: recipeExtension spawnEnv/composeSpawnEnv leaking DOCKER_CONTEXT or TLS vars or omitting COMPOSE_PROJECT_NAME
  it('pins spawnEnv, composeSpawnEnv, and runDockerCommand to Sulla runtime socket with COMPOSE_PROJECT_NAME', async() => {
    const dockerEnv = new SullaDockerEnvironment({
      platform:       'darwin',
      resourcesDir:   '/res',
      integrationDir: '/int',
      baseEnv:        {
        PATH:              '/opt/homebrew/bin:/usr/bin',
        SULLA_RUNTIME_DIR: '/tmp/sulla-rt',
        DOCKER_CONTEXT:    'orbstack',
        DOCKER_HOST:       'unix:///Users/tester/.orbstack/run/docker.sock',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH:  '/certs',
        UNDEF_VALUE:       undefined,
      },
    });
    const extension = new TestableRecipeExtension('my-recipe', '1.0.0', catalogEntry('my-recipe'), dockerEnv);

    const spawnEnv = extension.getSpawnEnv();
    const composeEnv = extension.getComposeSpawnEnv();

    expect(spawnEnv.DOCKER_HOST).toBe('unix:///tmp/sulla-rt/docker.sock');
    expect(spawnEnv).not.toHaveProperty('DOCKER_CONTEXT');
    expect(spawnEnv).not.toHaveProperty('DOCKER_TLS_VERIFY');
    expect(spawnEnv).not.toHaveProperty('DOCKER_CERT_PATH');
    expect(spawnEnv).not.toHaveProperty('COMPOSE_PROJECT_NAME');
    expect(spawnEnv.PATH.split(path.delimiter).slice(0, 3)).toEqual([
      path.join('/res', 'darwin', 'bin'),
      path.join('/res', 'darwin', 'docker-cli-plugins'),
      '/int',
    ]);
    expect(Object.values(spawnEnv).every(value => typeof value === 'string')).toBe(true);

    expect(composeEnv.DOCKER_HOST).toBe('unix:///tmp/sulla-rt/docker.sock');
    expect(composeEnv.COMPOSE_PROJECT_NAME).toBe('sulla-my-recipe');
    expect(composeEnv).not.toHaveProperty('DOCKER_CONTEXT');
    expect(composeEnv).not.toHaveProperty('DOCKER_TLS_VERIFY');
    expect(composeEnv).not.toHaveProperty('DOCKER_CERT_PATH');

    await extension.execDockerCommand(['ps', '-q']);

    expect(spawnFile).toHaveBeenCalledWith('docker', ['ps', '-q'], expect.objectContaining({
      env: expect.objectContaining({
        DOCKER_HOST:          'unix:///tmp/sulla-rt/docker.sock',
        COMPOSE_PROJECT_NAME: 'sulla-my-recipe',
      }),
    }));
    const passedEnv = spawnFile.mock.calls[0]?.[2]?.env;

    expect(passedEnv).toBeDefined();
    expect(passedEnv).not.toHaveProperty('DOCKER_CONTEXT');
    expect(passedEnv).not.toHaveProperty('DOCKER_TLS_VERIFY');
    expect(passedEnv).not.toHaveProperty('DOCKER_CERT_PATH');
  });

  // Story: Jonathon's recipe extensions on Linux preserve rootless Docker when no Sulla socket exists
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: recipeExtension breaking Linux rootless Docker by overriding DOCKER_HOST when no Sulla runtime socket exists
  it('preserves Linux rootless DOCKER_HOST in composeSpawnEnv when no Sulla runtime socket exists', () => {
    const dockerEnv = new SullaDockerEnvironment({
      platform:       'linux',
      resourcesDir:   '/res',
      integrationDir: '/int',
      socketExists:   () => false,
      baseEnv:        {
        PATH:        '/usr/local/bin:/usr/bin',
        DOCKER_HOST: 'unix:///run/user/1000/docker.sock',
      },
    });
    const extension = new TestableRecipeExtension('linux-app', '1.0.0', catalogEntry('linux-app'), dockerEnv);
    const composeEnv = extension.getComposeSpawnEnv();

    expect(composeEnv.DOCKER_HOST).toBe('unix:///run/user/1000/docker.sock');
    expect(composeEnv.COMPOSE_PROJECT_NAME).toBe('sulla-linux-app');
  });
});
