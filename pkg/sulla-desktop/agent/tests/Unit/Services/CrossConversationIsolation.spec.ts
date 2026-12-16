// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentContainerOwnershipError, AgentContainerOwnershipGuard, AgentContainerRuntimeRegistry,
  ContainerExecutionContextFactory, currentAgentContainerRuntime, withAgentContainerRuntime,
} from '../../../services/AgentContainerRuntimeRegistry';
import type { AgentContainerRuntimeBinding } from '../../../services/AgentContainerRuntimeRegistry';
import { AmbientAgentScope } from '../../../services/AmbientAgentScope';
import { ChatHeartbeatScheduler } from '../../../services/ChatHeartbeatScheduler';
import { HeartbeatNoticeBuilder } from '../../../services/HeartbeatNoticeBuilder';
import { getProviderExecutionTransport, withProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';

const chatA: AgentContainerRuntimeBinding = {
  podId: 'pod-chat-A', subject: 'u', agentId: 'sulla-desktop', jobId: 'chat-thread-A', threadId: 'thread-A',
  deviceId: 'd', workspacePath: '/workspace',
};
const jobState = { metadata: { threadId: 'thread-job-M', delegatedJobId: 'job-M' } } as any;

describe('cross-conversation container isolation', () => {
  // risk: tenant isolation. A job turn must never be handed another chat's shell/tool identity.
  it('refuses to mint tool identity for a state when another conversation\'s runtime is ambient', () => {
    const registry = new AgentContainerRuntimeRegistry();
    const onMismatch = vi.fn();
    const factory = new ContainerExecutionContextFactory(() => registry.current(), undefined, new AgentContainerOwnershipGuard(onMismatch));
    registry.withRuntime(chatA, () => {
      expect(() => factory.create(jobState, 60_000)).toThrow(AgentContainerOwnershipError);
    });
    expect(onMismatch).toHaveBeenCalledTimes(1);
  });

  it('mints identity from the matching runtime (own thread) unchanged', () => {
    const registry = new AgentContainerRuntimeRegistry();
    const factory = new ContainerExecutionContextFactory(() => registry.current());
    const own = { ...chatA, threadId: 'thread-job-M', jobId: 'job-M' };
    const ctx = registry.withRuntime(own, () => factory.create(jobState, 60_000));
    expect(ctx?.thread_id).toBe('thread-job-M');
    expect(ctx?.job_id).toBe('job-M');
  });

  it('exits both the runtime and transport scope for foreign deliveries', () => {
    const transport = { runtime: 'container' } as any;
    withAgentContainerRuntime(chatA, () => withProviderExecutionTransport(transport, () => {
      expect(AmbientAgentScope.active()).toBe(true);
      AmbientAgentScope.exit(() => {
        expect(currentAgentContainerRuntime()).toBeUndefined();
        expect(getProviderExecutionTransport()).not.toBe(transport);
        expect(AmbientAgentScope.active()).toBe(false);
      });
    }));
  });
});

describe('heartbeat timers armed in a foreign scope', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(Date.UTC(2026, 10, 24, 20, 0, 0)) });
  afterEach(() => { vi.useRealTimers() });

  it('fire outside the arming turn\'s container runtime', async() => {
    // risk: a beat for conversation B delivered inside conversation A's container.
    let seen: AgentContainerRuntimeBinding | undefined = chatA;
    const deliver = vi.fn(async() => { seen = currentAgentContainerRuntime(); return true });
    const scheduler = new ChatHeartbeatScheduler({
      now: () => Date.now(), isGraphBusy: () => false, deliver,
      noticeBuilder: new HeartbeatNoticeBuilder('America/Los_Angeles'),
    } as any);
    withAgentContainerRuntime(chatA, () => scheduler.register({
      threadId: 'thread-B', channel: 'sulla-desktop', config: { intervalMinutes: 1, message: 'beat' }, onBeat: () => {},
    } as any));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deliver).toHaveBeenCalled();
    expect(seen).toBeUndefined();
  });
});
