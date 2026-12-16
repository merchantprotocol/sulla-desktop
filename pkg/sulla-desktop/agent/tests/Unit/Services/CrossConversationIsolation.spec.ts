// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AsyncResource } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentContainerRuntimeRegistry, ContainerExecutionContextFactory, currentAgentContainerRuntime, withAgentContainerRuntime,
} from '../../../services/AgentContainerRuntimeRegistry';
import { AgentContainerOwnershipError, AgentContainerOwnershipGuard, AgentContainerOwnerStamp } from '../../../services/AgentContainerOwnership';
import type { AgentContainerRuntimeBinding } from '../../../services/AgentContainerRuntimeRegistry';
import { AmbientAgentScope, DelegatedTurnScope } from '../../../services/AmbientAgentScope';
import { BackendGraphWebSocketService } from '../../../services/BackendGraphWebSocketService';
import { ChatHeartbeatScheduler } from '../../../services/ChatHeartbeatScheduler';
import { HeartbeatNoticeBuilder } from '../../../services/HeartbeatNoticeBuilder';
import { getProviderExecutionTransport, withProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';

const chatA: AgentContainerRuntimeBinding = {
  podId: 'pod-chat-A', subject: 'u', agentId: 'sulla-desktop', jobId: 'chat-thread-A', threadId: 'thread-A',
  deviceId: 'd', workspacePath: '/workspace',
};
const jobState = { metadata: { threadId: 'thread-job-M', delegatedJobId: 'job-M' } } as any;

/** Mints identity for `state` with chatA's runtime ambient, through the real factory and guard. */
class ChatAIdentityMinter {
  readonly refusals = vi.fn();
  private readonly registry = new AgentContainerRuntimeRegistry();
  private readonly factory = new ContainerExecutionContextFactory(() => this.registry.current(), undefined, new AgentContainerOwnershipGuard(this.refusals));
  mint(state: any) {
    return this.registry.withRuntime(chatA, () => this.factory.create(state, 60_000));
  }
}

/** Real Node timers carry the arming async context; vi fake timers do not. This one does, and fires on demand. */
class ContextCarryingTimers {
  private readonly armed = new Map<object, () => void>();
  readonly setTimer = ((callback: () => void) => {
    const handle = { unref: () => handle };
    this.armed.set(handle, AsyncResource.bind(callback));
    return handle;
  }) as unknown as typeof setTimeout;
  readonly clearTimer = ((handle: object) => { this.armed.delete(handle) }) as unknown as typeof clearTimeout;
  fireAll(): void {
    const due = [...this.armed.values()];
    this.armed.clear();
    for (const fire of due) fire();
  }
}

describe('cross-conversation container isolation', () => {
  // risk: tenant isolation. A job turn must never be handed another chat's shell/tool identity.
  it('refuses to mint tool identity for a state when another conversation\'s runtime is ambient', () => {
    const minter = new ChatAIdentityMinter();
    expect(() => minter.mint(jobState)).toThrow(AgentContainerOwnershipError);
    expect(minter.refusals).toHaveBeenCalledTimes(1);
  });

  // risk: tenant isolation. Only the ambient (ALS) fallback can leak; an explicit launcher binding is its own authority.
  it('guards the ambient runtime fallback but not an explicit binding passed by the session owner', () => {
    const refusals = vi.fn();
    const registry = new AgentContainerRuntimeRegistry();
    const factory = new ContainerExecutionContextFactory(() => registry.current(), undefined, new AgentContainerOwnershipGuard(refusals));
    expect(factory.create(jobState, 60_000, chatA)?.thread_id).toBe('thread-A');
    expect(refusals).not.toHaveBeenCalled();
    expect(() => registry.withRuntime(chatA, () => factory.create(jobState, 60_000))).toThrow(AgentContainerOwnershipError);
    expect(refusals).toHaveBeenCalledTimes(1);
  });

  it('mints identity from the matching runtime (own thread) unchanged', () => {
    const registry = new AgentContainerRuntimeRegistry();
    const factory = new ContainerExecutionContextFactory(() => registry.current());
    const own = { ...chatA, threadId: 'thread-job-M', jobId: 'job-M' };
    const ctx = registry.withRuntime(own, () => factory.create(jobState, 60_000));
    expect(ctx?.thread_id).toBe('thread-job-M');
    expect(ctx?.job_id).toBe('job-M');
  });

  // risk: memory/summarization break. Subconscious graphs run in-process inside their parent's container.
  it('mints identity for a subconscious state whose parent is the runtime\'s conversation', () => {
    const minter = new ChatAIdentityMinter();
    const stamped = { metadata: { threadId: 'subconscious_1_1', parentConversationId: 'thread-A', containerOwnerThreadId: 'thread-A' } } as any;
    const legacy = { metadata: { threadId: 'subconscious_1_2', parentConversationId: 'thread-A' } } as any;
    expect(minter.mint(stamped)?.thread_id).toBe('thread-A');
    expect(minter.mint(legacy)?.thread_id).toBe('thread-A');
    expect(minter.refusals).not.toHaveBeenCalled();
  });

  // risk: tenant isolation. Only legacy subconscious graphs may vouch for themselves with parentConversationId.
  it('refuses a non-subconscious state that claims the runtime\'s conversation only through parentConversationId', () => {
    const minter = new ChatAIdentityMinter();
    const claimed = { metadata: { threadId: 'thread-job-M', parentConversationId: 'thread-A' } } as any;
    expect(() => minter.mint(claimed)).toThrow(AgentContainerOwnershipError);
    expect(minter.refusals).toHaveBeenCalledTimes(1);
  });

  // risk: workflows break. Playbook sub-agents (and their ExecWorker sessions) run inside the chat's container.
  it('mints identity for a workflow sub-agent stamped with the runtime\'s conversation as owner', () => {
    const minter = new ChatAIdentityMinter();
    const child = { metadata: { threadId: 'workflow-playbook-node-1-1', workflowParentChannel: 'sulla-desktop', containerOwnerThreadId: 'thread-A' } } as any;
    expect(minter.mint(child)?.thread_id).toBe('thread-A');
    expect(minter.refusals).not.toHaveBeenCalled();
  });

  // risk: tenant isolation. A child of another conversation must not borrow this pod.
  it('refuses a child state owned by a different conversation', () => {
    const minter = new ChatAIdentityMinter();
    const foreignWorkflowChild = { metadata: { threadId: 'workflow-subwf-n-1', containerOwnerThreadId: 'thread-B' } } as any;
    const foreignSubconscious = { metadata: { threadId: 'subconscious_9_9', parentConversationId: 'thread-B', containerOwnerThreadId: 'thread-B' } } as any;
    expect(() => minter.mint(foreignWorkflowChild)).toThrow(AgentContainerOwnershipError);
    expect(() => minter.mint(foreignSubconscious)).toThrow(AgentContainerOwnershipError);
    expect(minter.refusals).toHaveBeenCalledTimes(2);
  });

  it('stamps nested children with the top conversation, not the intermediate child thread', () => {
    const stamp = new AgentContainerOwnerStamp();
    const child: Record<string, unknown> = { threadId: 'workflow-subwf-n-2' };
    stamp.stamp(child, { threadId: 'workflow-playbook-n-1', containerOwnerThreadId: 'thread-A' });
    expect(child.containerOwnerThreadId).toBe('thread-A');
    const minter = new ChatAIdentityMinter();
    expect(minter.mint({ metadata: child })?.thread_id).toBe('thread-A');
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

  // risk: a wake/message for conversation B executed inside conversation A's container.
  it('dispatchToAgent runs the target turn outside the caller\'s container runtime', async() => {
    const service = Object.create(BackendGraphWebSocketService.prototype) as BackendGraphWebSocketService;
    let seen: AgentContainerRuntimeBinding | undefined | 'not-called' = 'not-called';
    (service as any).dispatchToAgentInScope = async() => { seen = currentAgentContainerRuntime(); return { delivered: true } };
    await withAgentContainerRuntime(chatA, () => service.dispatchToAgent('sulla-desktop', 'user', 'hello', 'thread-B'));
    expect(seen).not.toBe('not-called');
    expect(seen).not.toBe(chatA);
    expect(seen).toBeUndefined();
  });

  // risk: a delegated VM job inheriting its spawner's container scope.
  it('runs a VM job turn outside the spawner\'s scope and a container job inside its own lifecycle', async() => {
    const own = { ...chatA, podId: 'pod-job-M', threadId: 'thread-job-M', jobId: 'job-M' };
    const lifecycle = { execute: <T>(action: () => T) => withAgentContainerRuntime(own, action) };
    const [vmSeen, containerSeen] = await withAgentContainerRuntime(chatA, () => Promise.all([
      new DelegatedTurnScope(undefined).run(async() => currentAgentContainerRuntime()),
      new DelegatedTurnScope(lifecycle).run(async() => currentAgentContainerRuntime()),
    ]));
    expect(vmSeen).toBeUndefined();
    expect(containerSeen).toBe(own);
  });
});

describe('heartbeat timers armed in a foreign scope', () => {
  // risk: a beat for conversation B delivered inside conversation A's container.
  it('fire outside the arming turn\'s container runtime', async() => {
    const timers = new ContextCarryingTimers();
    let clock = Date.UTC(2026, 10, 24, 20, 0, 0);
    let seen: AgentContainerRuntimeBinding | undefined | 'not-delivered' = 'not-delivered';
    const deliver = vi.fn(async() => { seen = currentAgentContainerRuntime(); return true });
    const scheduler = new ChatHeartbeatScheduler({
      now: () => clock, setTimer: timers.setTimer, clearTimer: timers.clearTimer, isGraphBusy: () => false, deliver,
      noticeBuilder: new HeartbeatNoticeBuilder('America/Los_Angeles'),
    } as any);
    withAgentContainerRuntime(chatA, () => scheduler.register({
      threadId: 'thread-B', channel: 'sulla-desktop', config: { intervalMinutes: 1, message: 'beat' }, onBeat: () => {},
    } as any));
    clock += 60_000;
    timers.fireAll();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalled());
    expect(seen).toBeUndefined();
  });
});
