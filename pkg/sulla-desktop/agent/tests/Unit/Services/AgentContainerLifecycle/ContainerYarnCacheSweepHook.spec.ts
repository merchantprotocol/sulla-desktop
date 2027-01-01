// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { AgentContainerExecPort } from '@pkg/agent/services/AgentWorkspaceGitStateRecorder';
import { AgentContainerWakeFlow, ContainerStopReasonPolicy } from '@pkg/agent/services/AgentContainerWakeFlow';
import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import type { ContainerBeforeStopContext, ContainerWorkspaceLookupPort, DependencyReclaimSettingsPort } from '@pkg/main/agentContainerLifecycle/ContainerBeforeStopHook';
import { DependencyReclaimBeforeStopHook } from '@pkg/main/agentContainerLifecycle/ContainerBeforeStopHook';
import type { DependencyReclaimTarget, DependencyReclaimer } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimTypes';
import type { AgentContainerWorkspaceInfo } from '@pkg/main/agentContainerLifecycle/AgentContainerWorkspaceLocator';
import { ContainerYarnCacheSweepHook, SequentialContainerBeforeStopHook } from '@pkg/main/agentContainerLifecycle/ContainerYarnCacheSweepHook';

const CTX: ContainerBeforeStopContext = { containerName: 'sulla-agent-job-7', persistenceHash: 'fedcba9876543210', reason: 'park' };

class RecordingExec implements AgentContainerExecPort {
  readonly calls: { containerName: string; args: string[]; timeoutMs: number }[] = [];
  constructor(private readonly failure?: Error, private readonly order?: string[]) {}

  async exec(containerName: string, args: string[], timeoutMs: number): Promise<string> {
    this.calls.push({ containerName, args, timeoutMs });
    this.order?.push('yarn');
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
  it.each(['park', 'close', 'idle', 'stop', 'abort'] as const)('runs the image sweep for reason %s', async(reason) => {
    // risk: disk exhaustion — a parked container keeps a killed Yarn call's multi-GB cache while stopped
    const exec = new RecordingExec();
    await new ContainerYarnCacheSweepHook(exec, new RecordingLog(), 5_000).beforeStop({ ...CTX, reason });
    expect(exec.calls).toEqual([{ containerName: CTX.containerName, args: ['/usr/local/libexec/sulla-yarn-cache-sweep', '--all'], timeoutMs: 5_000 }]);
  });

  it.each(['abort', 'stop'] as const)('logs and never throws when the sweep fails on %s', async(reason) => {
    // risk: stop availability — cache cleanup failure must not block stop_agent_job or lifecycle abort
    const log = new RecordingLog();
    await expect(new ContainerYarnCacheSweepHook(new RecordingExec(new Error('no such file')), log, 5_000).beforeStop({ ...CTX, reason })).resolves.toBeUndefined();
    expect(log.lines.join('\n')).toMatch(new RegExp(`${ reason } Yarn cache sweep failed: no such file`));
  });

  it.each([
    ['delegated-task-parked', ['deps', 'yarn']],
    ['delegated-job-completed', ['deps', 'yarn']],
    ['conversation-idle-timeout', ['yarn']],
    ['stop', ['yarn']],
    ['stop-agent-job', ['yarn']],
    ['failure-stop', ['yarn']],
    ['lifecycle-abort', ['yarn']],
    ['lifecycle-close', ['yarn']],
    ['service-dispose', []],
    ['app-shutdown', []],
    ['container-disappeared', []],
  ] as const)('dispatches before-stop work for %s in the expected order', async(closeReason, expectedOrder) => {
    // risk: disk exhaustion and stop latency — only park/close reclaim deps; fast sweep runs for live stop paths
    const order: string[] = [];
    const reclaimer: DependencyReclaimer = {
      reclaim: async() => { order.push('deps'); return { bytesFreed: 0, removedPaths: [] } },
    };
    const containers: ContainerWorkspaceLookupPort = {
      inspect: async(name): Promise<AgentContainerWorkspaceInfo> => ({
        id: name, name, running: true, labels: {}, persistenceHash: CTX.persistenceHash, workingDir: '/workspace', upperDir: null,
      }),
      targetFor: (info): DependencyReclaimTarget => ({ kind: 'container', containerName: info.name, workspaceRoot: '/workspace' }),
    };
    const settings: DependencyReclaimSettingsPort = { read: async() => ({ agentLifecycleEnabled: true, depsIdleMs: 15 * 60_000 }) };
    const logger = new RecordingLog();
    const dependencyHook = new DependencyReclaimBeforeStopHook(reclaimer, containers, settings, logger);
    const yarnExec = new RecordingExec(undefined, order);
    const yarnHook = new ContainerYarnCacheSweepHook(yarnExec, logger, 5_000);
    const flow = new AgentContainerWakeFlow(new AgentWorkspaceRemovalGate(), logger);
    const policy = new ContainerStopReasonPolicy();

    await flow.beforeStop(new SequentialContainerBeforeStopHook([dependencyHook, yarnHook]), {
      ...CTX,
      reason: policy.classify(closeReason),
    });

    expect(order).toEqual(expectedOrder);
    expect(yarnExec.calls).toHaveLength(expectedOrder.length ? 1 : 0);
  });
});
