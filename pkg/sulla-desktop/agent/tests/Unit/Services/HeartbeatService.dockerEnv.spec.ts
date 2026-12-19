// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'path';

import {
  beforeEach, describe, expect, it, vi,
} from 'vitest';

const {
  runCommand,
  settingsGet,
  notifyCreate,
} = vi.hoisted(() => ({
  runCommand:   vi.fn<(cmd: string, args: string[], opts?: { env?: Record<string, string> }) => Promise<{ stdout: string; stderr: string; exitCode: number }>>(),
  settingsGet:  vi.fn<() => Promise<boolean>>(() => Promise.resolve(false)),
  notifyCreate: vi.fn<() => Promise<void>>(() => Promise.resolve(undefined)),
}));

vi.mock('../../../tools/util/CommandRunner', () => ({ runCommand }));
vi.mock('../../../../main/SleepPreventionService', () => ({
  startCaffeinate: vi.fn(),
  stopCaffeinate:  vi.fn(),
  scheduleWake:    vi.fn(),
}));
vi.mock('../../../database/models/HeartbeatRunAuditModel', () => ({
  HeartbeatRunAuditModel: { create: vi.fn() },
}));
vi.mock('../../../database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: { get: settingsGet, set: vi.fn() },
}));
vi.mock('@pkg/main/chromeApi', () => ({
  getChromeApi: () => ({
    notifications: { create: notifyCreate },
  }),
}));

import { HeartbeatService } from '../../../services/HeartbeatService';

import { SullaDockerEnvironment } from '@pkg/utils/SullaDockerEnvironment';

describe('HeartbeatService container health Docker env pinning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsGet.mockResolvedValue(false);
  });

  // Story: Jonathon's Heartbeat container health monitor inspects Sulla VM containers even when OrbStack or Docker Desktop is the shell's active Docker context
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: HeartbeatService checkContainerHealth calling docker ps/inspect/logs without pinned Sulla DOCKER_HOST or leaking DOCKER_CONTEXT/TLS vars
  it('passes pinned Sulla Docker env to docker ps, inspect, and logs and alerts on unhealthy containers', async() => {
    runCommand
      .mockResolvedValueOnce({ stdout: 'cid-1\n', stderr: '', exitCode: 0 })
      .mockResolvedValueOnce({
        stdout: JSON.stringify({
          Name:  '/sulla-vault',
          State: {
            Status:       'exited',
            OOMKilled:    true,
            RestartCount: 2,
            Error:        'OOM killed',
            StartedAt:    '2020-01-01T00:00:00Z',
          },
        }),
        stderr:   '',
        exitCode: 0,
      })
      .mockResolvedValueOnce({
        stdout:   'FATAL ERROR: JavaScript heap out of memory\n',
        stderr:   '',
        exitCode: 0,
      });

    const dockerEnv = new SullaDockerEnvironment({
      platform:       'darwin',
      resourcesDir:   '/res',
      integrationDir: '/int',
      baseEnv:        {
        PATH:              '/opt/homebrew/bin:/usr/bin',
        SULLA_RUNTIME_DIR: '/tmp/sulla-hb-rt',
        DOCKER_CONTEXT:    'orbstack',
        DOCKER_HOST:       'unix:///Users/tester/.orbstack/run/docker.sock',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH:  '/certs',
      },
    });
    const service = new HeartbeatService(dockerEnv);

    await (service as unknown as { checkAndMaybeTrigger: () => Promise<void> }).checkAndMaybeTrigger();

    expect(runCommand).toHaveBeenCalledTimes(3);
    const subcommands = runCommand.mock.calls.map(call => call[1][0]);

    expect(subcommands).toEqual(['ps', 'inspect', 'logs']);

    for (const [cmd, _args, opts] of runCommand.mock.calls) {
      expect(cmd).toBe('docker');
      expect(opts?.env?.DOCKER_HOST).toBe('unix:///tmp/sulla-hb-rt/docker.sock');
      expect(opts?.env).not.toHaveProperty('DOCKER_CONTEXT');
      expect(opts?.env).not.toHaveProperty('DOCKER_TLS_VERIFY');
      expect(opts?.env).not.toHaveProperty('DOCKER_CERT_PATH');
      expect(opts?.env?.PATH.split(path.delimiter)[0]).toBe(path.join('/res', 'darwin', 'bin'));
    }

    const alerts = service.getHistory().filter(event => event.type === 'container_alert');

    expect(alerts).toHaveLength(1);
    expect(alerts[0].message).toContain('sulla-vault');
    expect(notifyCreate).toHaveBeenCalledWith(
      'container-health-sulla-vault',
      expect.objectContaining({ title: 'Sulla container alert: sulla-vault' }),
    );
  });
});
