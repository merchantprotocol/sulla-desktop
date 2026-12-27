// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Epic B "Chats keep their Sulla tools after a reset" (asked by Jonathon 2026-12-26,
// Memory/sulla/chat-access-survives-reset ACCEPTANCE R1/R2/R5/R6/R7).
// Drives the real chat-turn path (BackendGraphWebSocketService.runInConversationContainer
// -> conversationContainer -> ContainerLifecycleRecoveryRunner) with a fake container
// lifecycle at the launcher edge. Each fake lifecycle carries its own capability run,
// so "a new pass" is visible as a new lifecycle with a new run.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createAgentContainerLifecycle, launched, bootTracker } = vi.hoisted(() => {
  const launched: any[] = [];
  const bootTracker: { registry?: { isRecovering(threadId?: string): boolean } } = {};
  return {
    launched,
    bootTracker,
    createAgentContainerLifecycle: vi.fn(async(run: any) => {
      const seq = launched.length + 1;
      const lifecycle: any = {
        // Whether the stranded-job sweep was held off for this thread while the container booted.
        bootHeld:      bootTracker.registry?.isRecovering(run.state?.metadata?.threadId),
        containerName: `sulla-agent-chat-${ seq }`,
        capabilityJti: `fixture-jti-${ seq }-6f0c2d`,
        capabilityRun: `fixture-run-${ seq }-9a41be`,
        workspacePath: '/workspace',
        threadId:      run.state?.metadata?.threadId,
        closed:        false,
        closeReasons:  [] as string[],
        reusable:      { reusable: true } as { reusable: boolean; reason?: string; detail?: string },
        executions:    0,
        verifyReusable: vi.fn(async() => lifecycle.reusable),
        close:         vi.fn(async(reason?: string) => { lifecycle.closed = true; lifecycle.closeReasons.push(String(reason)); return {} }),
        execute:       (action: () => unknown) => { lifecycle.executions++; return action() },
      };
      launched.push(lifecycle);
      return lifecycle;
    }),
  };
});
vi.mock('../../../services/AgentContainerLauncher', () => ({ createAgentContainerLifecycle }));
const { captureProviderCliSnapshot } = vi.hoisted(() => ({
  captureProviderCliSnapshot: vi.fn(() => Promise.resolve({ 'claude-code': { mode: 'image-default' }, codex: { mode: 'image-default' } })),
}));
vi.mock('@pkg/backend/providerCliUpdates', () => ({ captureProviderCliSnapshot }));
vi.mock('@pkg/main/vmStorageRetention/ProviderCliCacheRuntime', () => ({
  providerCliCacheRuntime: { liveSnapshots: { hold: () => ({ release: () => {} }) } },
}));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

import { ActiveContainerRecoveryRegistry } from '../../../app/Services/ActiveContainerRecoveryRegistry';
import { ContainerLifecycleLostError } from '../../../languagemodels/cliFaultRecovery';

bootTracker.registry = ActiveContainerRecoveryRegistry.shared;
import { LifecycleReconnectLogger } from '../../../services/AgentLifecycleLivenessVerifier';
import { CapabilityRevocationDetector } from '../../../services/CapabilityRevocationDetector';

/** The exact body sulla-tools returns (services/sulla-tools/src/index.ts) once a lifecycle's live key is gone. */
const REVOKED_BODY = JSON.stringify({
  success: false,
  error:   { code: 'revoked', message: 'Capability token belongs to an agent container lifecycle that is no longer live' },
  request_id: 'fixture-request',
});
const OK_BODY = JSON.stringify({ success: true, result: { pong: true } });

const chatState = (threadId: string, messages: any[] = []) => ({
  messages,
  metadata: { threadId, agentId: 'sulla-desktop', wsChannel: 'sulla-desktop', agent: { provider: 'codex' } },
}) as any;

const reconnectLines = (info: ReturnType<typeof vi.spyOn>) => info.mock.calls
  .map(call => String(call[0])).filter(line => line.includes('Silent lifecycle reconnect'));

async function chatService() {
  // Resolve the lazily imported edges once up front: concurrent first turns (R5) race Vitest's dynamic-import mocking.
  await import('@pkg/backend/providerCliUpdates');
  await import('../../../services/AgentContainerLauncher');
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  const service: any = Object.create(BackendGraphWebSocketService.prototype);
  // Object.create skips field initializers; give the turn path the collaborators the constructor builds.
  service.conversationContainers = new Map();
  service.conversationContainerStarts = new Map();
  service.activeAborts = new Map();
  service.capabilityRevocationDetector = new CapabilityRevocationDetector();
  service.lifecycleReconnectLogger = new LifecycleReconnectLogger(console);
  service.resolveConversationContainerModel = async() => ({ provider: 'codex' });
  service.emitMessage = vi.fn();
  service.emitHumanSendReceipt = vi.fn();
  /** One chat turn, the way the UI dispatch runs graph.execute inside the conversation container. */
  service.turn = (state: any, action: () => unknown) =>
    service.runInConversationContainer(state, 'sulla-desktop', state.metadata.threadId, action);
  return service;
}

describe('chats keep their Sulla tools after a reset', () => {
  let info: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    launched.length = 0;
    createAgentContainerLifecycle.mockClear();
    info = vi.spyOn(console, 'info').mockImplementation(() => {});
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const lifecycle of launched) lifecycle.closed = true; // stop idle timers from reaping across tests
    info.mockRestore();
    warn.mockRestore();
  });

  // Story: Jonathon can send the next message in a chat whose container was replaced (or whose pass was wiped) while idle, and its sulla CLI calls just work
  // Asked: 2026-12-26 · Source: Feature Brief "Chats keep their Sulla tools after a reset", ACCEPTANCE R1 (+ R6 silent)
  // Catches: the next turn reusing the dead lifecycle (CLI stays "revoked"), a user-visible notice, or no diagnostic line
  it('R1/R6: the next turn after an idle reset runs on a fresh pass, silently, with one secret-free log line', async() => {
    const service = await chatService();
    const state = chatState('chat-idle');
    await service.turn(state, () => 'turn 1');
    const first = launched[0];

    // Redis restart / VM reboot while idle: the lifecycle is still open in Desktop but its live key is gone.
    first.reusable = { reusable: false, reason: 'capability-liveness-lost', detail: 'missing-in-redis' };
    const ran: string[] = [];
    const result = await service.turn(state, () => { ran.push(launched.at(-1).containerName); return 'turn 2' });

    expect(result).toBe('turn 2');
    expect(launched).toHaveLength(2);
    const second = launched[1];
    expect(ran).toEqual([second.containerName]);
    expect(second.executions).toBe(1);
    expect(second.capabilityRun).not.toBe(first.capabilityRun);
    expect(first.closed).toBe(true);
    // R6: silent — nothing is sent to the chat — and exactly one diagnostic line without pass material.
    expect(service.emitMessage).not.toHaveBeenCalled();
    const lines = reconnectLines(info);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('chat-idle');
    for (const secret of [first.capabilityJti, first.capabilityRun, second.capabilityJti, second.capabilityRun]) {
      expect(lines[0]).not.toContain(secret);
    }
  });

  // Story: A chat whose Redis restarts or whose pass is wiped mid-turn gets a fresh pass in that turn, without the turn being replayed
  // Asked: 2026-12-26 · Source: Feature Brief ACCEPTANCE R2 + break-it "Redis restart mid-turn"; PR #4670 review (no graph re-run: a replay would repeat the turn's side effects)
  // Catches: a revoked CLI result left unhandled (next call still refused), or the finished turn being run a second time
  it('R2: a revoked tool result on a confirmed-lost pass rotates to a fresh pass once and does not replay the turn', async() => {
    const service = await chatService();
    const state = chatState('chat-mid-turn');
    let attempts = 0;
    const result = await service.turn(state, () => {
      attempts++;
      const current = launched.at(-1);
      current.reusable = { reusable: false, reason: 'capability-liveness-lost', detail: 'missing-in-redis' }; // Redis restarted under the turn
      state.messages.push({ role: 'tool', content: REVOKED_BODY });
      return { attempts, ranIn: current.containerName };
    });

    expect(attempts).toBe(1);
    expect(result).toEqual({ attempts: 1, ranIn: launched[0].containerName });
    expect(launched).toHaveLength(2);
    expect(launched[0].closed).toBe(true);
    expect(launched[0].closeReasons).toEqual(['capability-liveness-lost']);
    expect(launched[1].capabilityRun).not.toBe(launched[0].capabilityRun);
    expect(service.conversationContainers.get('chat-mid-turn').lifecycle).toBe(launched[1]);
    expect(service.emitMessage).not.toHaveBeenCalled();
    expect(reconnectLines(info)).toHaveLength(1);
  });

  // Story: An agent that replays an old token from inside a healthy chat container gets the refusal as output, and its own container and turn are left alone
  // Asked: 2026-12-26 · Source: Feature Brief ACCEPTANCE R4 (break-it "replay old token after rebuild"); PR #4670 review (a revoked envelope is only a hint)
  // Catches: a refused foreign/old token tearing down the chat's healthy container and replaying the turn's side effects
  it('R4: a revoked result from a replayed old token leaves the healthy container running and the turn unreplayed', async() => {
    const service = await chatService();
    const state = chatState('chat-replay');
    let attempts = 0;
    const result = await service.turn(state, () => {
      attempts++;
      state.messages.push({ role: 'tool', content: REVOKED_BODY }); // sulla-tools refused the old token
      return 'agent explained the refusal';
    });

    expect(result).toBe('agent explained the refusal');
    expect(attempts).toBe(1);
    expect(launched).toHaveLength(1);
    expect(launched[0].closed).toBe(false);
    expect(launched[0].closeReasons).toEqual([]);
    expect(state.messages.at(-1)).toEqual({ role: 'tool', content: REVOKED_BODY }); // the refusal stays visible as output
    expect(service.emitMessage).not.toHaveBeenCalled();
    expect(reconnectLines(info)).toHaveLength(0);
  });

  // Story: A graph-message fallback that cannot verify the pass (Redis briefly unreachable) never tears down the chat's container
  // Asked: 2026-12-26 · Source: PR #4670 review (live or unknown -> pass through, no teardown); ACCEPTANCE R5 reconnect-storm guard
  // Catches: a failing verification being read as proof of loss, rebuilding every chat during a Redis blip
  it('R2: a revoked result with a failing liveness check passes through without teardown', async() => {
    const service = await chatService();
    const state = chatState('chat-unknown');
    let attempts = 0;
    await service.turn(state, () => {
      attempts++;
      launched.at(-1).verifyReusable.mockRejectedValueOnce(new Error('redis unreachable'));
      state.messages.push({ role: 'tool', content: REVOKED_BODY });
      return 'done';
    });

    expect(attempts).toBe(1);
    expect(launched).toHaveLength(1);
    expect(launched[0].closed).toBe(false);
  });

  // Story: A chat whose container vanishes mid-turn (thrown "lifecycle lost", e.g. the lease check found no live key) recovers in the same turn
  // Asked: 2026-12-26 · Source: Feature Brief ACCEPTANCE R2 + break-it "VM reboot with Desktop up"
  // Catches: a thrown lifecycle-lost error ending the turn instead of rebuilding once and retrying
  it('R2: a thrown lifecycle-lost error mid-turn rebuilds once and the retry succeeds', async() => {
    const service = await chatService();
    const state = chatState('chat-thrown');
    let attempts = 0;
    const result = await service.turn(state, () => {
      attempts++;
      if (attempts === 1) throw new ContainerLifecycleLostError(new Error('Agent container capability liveness lost: container-gone'));
      return 'recovered';
    });

    expect(result).toBe('recovered');
    expect(attempts).toBe(2);
    expect(launched).toHaveLength(2);
    expect(service.emitMessage).not.toHaveBeenCalled();
  });

  // Story: A chat that was already stuck on "revoked" before the fix recovers on its next turn with its whole history intact
  // Asked: 2026-12-26 · Source: Feature Brief ACCEPTANCE R7
  // Catches: old revoked tool results in the history re-triggering recovery every turn, or recovery dropping history
  it('R7: a chat holding a dead key recovers on its next turn; old revoked results in history never trigger a retry', async() => {
    const service = await chatService();
    const history = [
      { role: 'user', content: 'check my jobs' },
      { role: 'tool', content: REVOKED_BODY },
      { role: 'assistant', content: `The CLI said ${ REVOKED_BODY }` },
      { role: 'user', content: [{ type: 'tool_result', content: REVOKED_BODY }] },
    ];
    const state = chatState('chat-stuck', [...history]);
    await service.turn(state, () => 'warm');
    launched[0].reusable = { reusable: false, reason: 'capability-liveness-lost', detail: 'missing-in-redis' };

    let attempts = 0;
    await service.turn(state, () => { attempts++; state.messages.push({ role: 'tool', content: OK_BODY }); return 'ok' });

    expect(attempts).toBe(1);
    expect(launched).toHaveLength(2);
    expect(state.messages.slice(0, history.length)).toEqual(history);
    expect(state.messages).toHaveLength(history.length + 1);
  });

  // Story: Historical or quoted revoked text never makes a healthy turn tear down its container
  // Asked: 2026-12-26 · Source: Feature Brief ACCEPTANCE R7; manager review ask (a) on ContainerLifecycleRecoveryRunner scanning the whole turn result
  // Catches: the runner matching the revoked envelope anywhere in the returned graph state (history, summaries) and forcing a needless rebuild
  it('(a): a returned graph state that quotes old revoked results does not trigger recovery', async() => {
    const service = await chatService();
    const state = chatState('chat-quoted', [
      { role: 'tool', content: REVOKED_BODY },
      { role: 'assistant', content: REVOKED_BODY },
    ]);
    state.metadata.finalSummary = REVOKED_BODY;
    state.metadata.subGraph = { state: 'completed', response: REVOKED_BODY };
    let attempts = 0;
    const result = await service.turn(state, () => {
      attempts++;
      // This turn: an assistant answer quoting the error, and a healthy tool call.
      state.messages.push({ role: 'assistant', content: `Earlier you saw: ${ REVOKED_BODY }` });
      state.messages.push({ role: 'tool', content: OK_BODY });
      return state;
    });

    expect(result).toBe(state);
    expect(attempts).toBe(1);
    expect(launched).toHaveLength(1);
    expect(launched[0].closed).toBe(false);
  });

  // Story: After a Redis restart, VM reboot or app restart, every open chat gets working tools on its next turn
  // Asked: 2026-12-26 · Source: Feature Brief ACCEPTANCE R5 + break-it "two chats reset at once"
  // Catches: concurrent reconnects sharing, crossing or skipping lifecycles so one chat stays revoked or runs in another chat's container
  it('R5: two chats reset at once each get their own fresh pass on their next turn', async() => {
    const service = await chatService();
    const a = chatState('chat-a');
    const b = chatState('chat-b');
    await service.turn(a, () => 'a1');
    await service.turn(b, () => 'b1');
    for (const lifecycle of launched) lifecycle.reusable = { reusable: false, reason: 'capability-liveness-lost', detail: 'missing-in-redis' };
    const before = [...launched];

    const ranIn: Record<string, string> = {};
    const current = (threadId: string) => service.conversationContainers.get(threadId).lifecycle;
    // Both passes died at the same moment; each chat's next turn runs in turn. (Vitest can hand a
    // concurrent dynamic import of a mocked module the real module, so the turns are not overlapped here.)
    await service.turn(a, () => { ranIn.a = current('chat-a').containerName });
    await service.turn(b, () => { ranIn.b = current('chat-b').containerName });

    expect(launched).toHaveLength(4);
    expect(before.every(lifecycle => lifecycle.closed)).toBe(true);
    const fresh = launched.slice(2);
    expect(new Set(fresh.map(lifecycle => lifecycle.threadId))).toEqual(new Set(['chat-a', 'chat-b']));
    expect(fresh.find(lifecycle => lifecycle.threadId === 'chat-a').containerName).toBe(ranIn.a);
    expect(fresh.find(lifecycle => lifecycle.threadId === 'chat-b').containerName).toBe(ranIn.b);
    expect(reconnectLines(info)).toHaveLength(2);
    expect(service.emitMessage).not.toHaveBeenCalled();
  });

  // Story: A chat or worker that is booting or rebuilding its container is never flagged stranded in that window
  // Asked: 2026-12-26 · Source: ACCEPTANCE R3 (manager direction 2026-12-26, Fix B round 2: boot hold during first launch and rebuild)
  // Catches: the liveness sweep failing a task as "lost" while its new container is still starting
  it('R3: holds the stranded sweep off for the thread during first launch and mid-turn rebuild, then releases it', async() => {
    const service = await chatService();
    const state = chatState('chat-boot');
    let attempts = 0;
    await service.turn(state, () => {
      attempts++;
      expect(ActiveContainerRecoveryRegistry.shared.isRecovering('chat-boot')).toBe(false); // the graph runs unheld
      if (attempts === 1) throw new ContainerLifecycleLostError(new Error('container-gone'));
      return 'ok';
    });

    expect(launched.map(lifecycle => lifecycle.bootHeld)).toEqual([true, true]);
    expect(ActiveContainerRecoveryRegistry.shared.isRecovering('chat-boot')).toBe(false);
  });
});
