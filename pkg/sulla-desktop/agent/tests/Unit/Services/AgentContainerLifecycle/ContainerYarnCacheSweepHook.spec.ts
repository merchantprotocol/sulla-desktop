// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { AgentContainerExecPort } from '@pkg/agent/services/AgentWorkspaceGitStateRecorder';
import type { ContainerBeforeStopContext, ContainerBeforeStopHook } from '@pkg/main/agentContainerLifecycle/ContainerBeforeStopHook';
import { ContainerYarnCacheSweepHook, SequentialContainerBeforeStopHook } from '@pkg/main/agentContainerLifecycle/ContainerYarnCacheSweepHook';

const CTX: ContainerBeforeStopContext = { containerName: 'sulla-agent-job-7', persistenceHash: 'fedcba9876543210', reason: 'park' };

class RecordingExec implements AgentContainerExecPort {
  readonly calls: { containerName: string; args: string[]; timeoutMs: number }[] = [];
  constructor(private readonly failure?: Error) {}

  async exec(containerName: string, args: string[], timeoutMs: number): Promise<string> {
    this.calls.push({ containerName, args, timeoutMs });
    if (this.failure) throw this.failure;
    return '';
  }
}

class RecordingLog {
  readonly lines: string[] = [];
  info(line: string): void { this.lines.push(line) }
  warn(line: string): void { this.lines.push(line) }
}

describe('C2 parked: Yarn per-call caches cleared before stop', () => {
  it('runs the image sweep for every per-call cache in /tmp/.cache/yarn inside the stopping container', async() => {
    // risk: disk exhaustion — a parked container keeps a killed Yarn call's multi-GB cache while stopped
    const exec = new RecordingExec();
    await new ContainerYarnCacheSweepHook(exec, new RecordingLog(), 5_000).beforeStop(CTX);
    expect(exec.calls).toEqual([{ containerName: CTX.containerName, args: ['/usr/local/libexec/sulla-yarn-cache-sweep', '--all'], timeoutMs: 5_000 }]);
  });

  it('logs and never throws when the sweep fails, so the stop goes on', async() => {
    // risk: an old image without the sweep script must not block a park
    const log = new RecordingLog();
    await expect(new ContainerYarnCacheSweepHook(new RecordingExec(new Error('no such file')), log).beforeStop(CTX)).resolves.toBeUndefined();
    expect(log.lines.join('\n')).toMatch(/Yarn cache sweep failed: no such file/);
  });

  it('runs the dependency reclaim and the Yarn sweep in order', async() => {
    // risk: composing hooks must keep the existing C2 deps reclaim
    const order: string[] = [];
    const named = (name: string): ContainerBeforeStopHook => ({ beforeStop: async() => { order.push(name) } });
    await new SequentialContainerBeforeStopHook([named('deps'), named('yarn')]).beforeStop(CTX);
    expect(order).toEqual(['deps', 'yarn']);
  });
});
