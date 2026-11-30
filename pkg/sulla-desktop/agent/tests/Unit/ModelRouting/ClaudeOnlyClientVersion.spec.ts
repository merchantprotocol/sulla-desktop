// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Composition: the real worker-image CLI probe, the real CommandRunner, the
// real container-runtime registry and the real compatibility gate. Only the
// spawned sulla-runtime process is faked: the VM has Docker and the worker
// image's `claude`; an agent container has neither.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  image:    'ghcr.io/merchantprotocol/sulla-agent:sha-fixture-1',
  vmResult: { code: 0, stdout: '2.1.327 (Claude Code)\n', stderr: '' },
  routes:   [] as string[],
}));

vi.mock('child_process', async(importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const { EventEmitter } = await import('node:events');
  const spawn = (_command: string, args: string[]) => {
    const child = new EventEmitter() as any;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, end() {}, write() {} };
    child.kill = () => {};
    // Container route: `sulla-runtime exec -- docker exec -i <pod> /bin/bash -lc <script>`.
    const inContainer = args[2] === 'docker' && args[3] === 'exec';
    f.routes.push(inContainer ? 'container' : 'vm');
    const result = inContainer
      ? { code: 127, stdout: '', stderr: '/bin/bash: line 1: docker: command not found\n' }
      : f.vmResult;
    setImmediate(() => {
      if (result.stdout) child.stdout.emit('data', Buffer.from(result.stdout));
      if (result.stderr) child.stderr.emit('data', Buffer.from(result.stderr));
      child.emit('close', result.code);
    });
    return child;
  };
  return { ...actual, default: { ...actual, spawn }, spawn };
});
vi.mock('@pkg/utils/paths', () => ({ default: { sullaRuntime: '/fixture/sulla-runtime' } }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: async(_key: string, fallback: unknown) => fallback, set: async() => undefined } }));
vi.mock('@pkg/agent/services/GuestRuntimeTransport', () => ({ getGuestRuntimeIdentity: async() => ({ uid: 501, gid: 1000 }) }));
vi.mock('@pkg/backend/sullaServiceImages', () => ({ resolveSullaServiceImage: () => ({ image: f.image, bundled: true }) }));
vi.mock('electron', () => ({ app: { getVersion: () => '1.7.6' } }));
vi.mock('@pkg/agent/tools/models/shared', () => ({
  CLI_PROVIDERS: { 'claude-code': { command: 'claude' }, codex: { command: 'codex' } },
  getCliStatus:  async() => ({ required: true, installed: false }),
}));

import { ModelCompatibilityService, ProviderClientStatus } from '@pkg/agent/languagemodels/ModelCompatibilityService';
import { withAgentContainerRuntime } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { getWorkerImageCliVersion } from '@pkg/backend/providerCliUpdates';
import { WorkerImageCliVersionProbe } from '@pkg/backend/WorkerImageCliVersionProbe';

const opus = { id: 'claude-opus-5-5', minimumClientVersion: '2.1.280' };
const binding = { podId: 'sulla-agent-fixture', subject: 'agent', jobId: 'job-fixture', deviceId: 'device-fixture', workspacePath: '/workspace' };
// A Claude-only install that never confirmed a CLI update in AI Models: no approvedProviderCliVersions.
const compatibility = () => new ModelCompatibilityService(provider => new ProviderClientStatus(async() => ({}), getWorkerImageCliVersion, async() => ({ required: true, installed: false })).get(provider));

describe('Claude-Code-only install resolving a version-gated model', () => {
  beforeEach(() => {
    f.routes = [];
    f.vmResult = { code: 0, stdout: '2.1.327 (Claude Code)\n', stderr: '' };
  });

  it('accepts claude-code/claude-opus-5-5 from inside a container-bound graph turn', async() => {
    // risk: every agent turn on a Claude-only install fails provider resolution
    f.image = 'ghcr.io/merchantprotocol/sulla-agent:sha-fixture-container';
    await expect(withAgentContainerRuntime(binding, () => compatibility().assertClient('claude-code', opus))).resolves.toBeUndefined();
    // The version check ran in the VM, never as `docker run` inside the agent container.
    expect(f.routes).toEqual(['vm']);
  });

  it('names the real reason when the worker image check fails, and does not remember the failure', async() => {
    // risk: an undiagnosable "client is not installed" with no cause
    f.image = 'ghcr.io/merchantprotocol/sulla-agent:sha-fixture-missing';
    f.vmResult = { code: 125, stdout: '', stderr: 'Unable to find image \'ghcr.io/merchantprotocol/sulla-agent:sha-fixture-missing\' locally\n' };
    await expect(compatibility().assertClient('claude-code', opus)).rejects.toThrow(/claude-code client is not installed \(.*exit 125.*Unable to find image/);

    f.vmResult = { code: 0, stdout: '2.1.327 (Claude Code)\n', stderr: '' };
    await expect(compatibility().assertClient('claude-code', opus)).resolves.toBeUndefined();
  });

  it('still refuses a worker CLI older than the model requires', async() => {
    // risk: running a model on a client that cannot serve it
    f.image = 'ghcr.io/merchantprotocol/sulla-agent:sha-fixture-old';
    f.vmResult = { code: 0, stdout: '2.1.100 (Claude Code)\n', stderr: '' };
    await expect(compatibility().assertClient('claude-code', opus)).rejects.toThrow('requires client 2.1.280 or newer (installed 2.1.100)');
  });
});

describe('worker image CLI version memory', () => {
  const probe = (image: string, outputs: string[]) => {
    const runs: string[] = [];
    const instance = new WorkerImageCliVersionProbe({
      supports:  provider => provider === 'claude-code',
      imageRef:  async() => image,
      run:       async(_provider, ref) => { runs.push(ref); return { exitCode: 0, stdout: outputs[Math.min(runs.length - 1, outputs.length - 1)], stderr: '' } },
      normalize: output => output.match(/\d+\.\d+\.\d+/)?.[0],
    });
    return { instance, runs };
  };

  it('re-reads a mutable image ref so a rebuilt image is never judged by its old CLI', async() => {
    // risk: a rebuilt sulla-agent:local downgrade passes the version gate on a stale version
    const { instance, runs } = probe('sulla-agent:local', ['2.1.327 (Claude Code)', '2.1.100 (Claude Code)']);
    await expect(instance.read('claude-code')).resolves.toBe('2.1.327');
    await expect(instance.read('claude-code')).resolves.toBe('2.1.100');
    expect(runs).toHaveLength(2);
  });

  it('remembers a verified version for an immutable bundled ref', async() => {
    // risk: a container start on every agent turn
    const { instance, runs } = probe('ghcr.io/merchantprotocol/sulla-agent:sha-287460a5367c7676c76328490b9600a3159c4340', ['2.1.327 (Claude Code)', '9.9.9']);
    await expect(instance.read('claude-code')).resolves.toBe('2.1.327');
    await expect(instance.read('claude-code')).resolves.toBe('2.1.327');
    expect(runs).toHaveLength(1);
  });
});
