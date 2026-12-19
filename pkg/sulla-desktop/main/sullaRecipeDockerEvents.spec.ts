// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'path';

import {
  afterEach, describe, expect, it, vi,
} from 'vitest';

vi.mock('@pkg/main/ipcMain', () => ({
  getIpcMainProxy: () => ({ handle: vi.fn() }),
}));
vi.mock('@pkg/main/marketplace/recipeRuntime', () => ({
  rewriteRecipeCompose: vi.fn(),
}));
vi.mock('@pkg/utils/logging', () => {
  const log = {
    log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
  };

  return { default: { background: log } };
});
vi.mock('@pkg/utils/paths', () => ({
  default: {
    resources:   '/res',
    integration: '/int',
  },
}));

import { dockerEnv } from './sullaRecipeDockerEvents';

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'PATH',
  'SULLA_RUNTIME_DIR',
  'SULLA_INSTANCE',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
];

function saveAndSetEnv(overrides: Record<string, string | undefined>): void {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      process.env[key] = value;
    }
  }
}

describe('sullaRecipeDockerEvents.dockerEnv', () => {
  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  // Story: Jonathon's recipe status, logs, shell PTY, and rail app Docker commands always target Sulla's VM on macOS
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: dockerEnv() leaking OrbStack DOCKER_CONTEXT or TLS vars or emitting undefined values to node-pty
  it('pins to Sulla runtime socket on macOS, strips conflicting Docker vars, prepends Sulla CLI dirs, and emits only strings', () => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' });
    saveAndSetEnv({
      PATH:              '/opt/homebrew/bin:/usr/bin',
      SULLA_RUNTIME_DIR: '/tmp/sulla-recipe-rt',
      DOCKER_CONTEXT:    'orbstack',
      DOCKER_HOST:       'unix:///Users/tester/.orbstack/run/docker.sock',
      DOCKER_TLS_VERIFY: '1',
      DOCKER_CERT_PATH:  '/certs',
    });

    const env = dockerEnv();

    expect(env.DOCKER_HOST).toBe('unix:///tmp/sulla-recipe-rt/docker.sock');
    expect(env).not.toHaveProperty('DOCKER_CONTEXT');
    expect(env).not.toHaveProperty('DOCKER_TLS_VERIFY');
    expect(env).not.toHaveProperty('DOCKER_CERT_PATH');
    expect(env.PATH.split(path.delimiter).slice(0, 3)).toEqual([
      path.join('/res', 'darwin', 'bin'),
      path.join('/res', 'darwin', 'docker-cli-plugins'),
      '/int',
    ]);
    expect(Object.values(env).every(value => typeof value === 'string')).toBe(true);
  });

  // Story: Jonathon's recipe Docker commands on Linux keep rootless Docker working when no Sulla runtime socket exists
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: dockerEnv() overriding Linux rootless DOCKER_HOST when SULLA_RUNTIME_DIR is unset
  it('preserves Linux rootless DOCKER_HOST when SULLA_RUNTIME_DIR is unset', () => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'linux' });
    saveAndSetEnv({
      PATH:        '/usr/local/bin:/usr/bin',
      DOCKER_HOST: 'unix:///run/user/1000/docker.sock',
    });

    const env = dockerEnv();

    expect(env.DOCKER_HOST).toBe('unix:///run/user/1000/docker.sock');
    expect(env).not.toHaveProperty('DOCKER_CONTEXT');
  });
});
