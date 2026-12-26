// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../../utils/logging', () => ({ default: { perf: { log: () => undefined } } }));
vi.mock('../../../utils/agentLogger', () => ({ frontendGraphLogger: console }));
vi.mock('../../../app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {
  jobs: { markTaskCompletionFirstDelivered: vi.fn(async() => undefined) },
  service: { markTaskCompletionFirstDelivered: vi.fn(async() => undefined) },
  completionAcknowledgements: { acknowledge: vi.fn(async() => undefined), release: vi.fn(async() => undefined) },
} }));
vi.mock('../../../database/models/AgentJobMessagingModel', () => ({ AgentJobMessagingModel: {
  markMessagesDelivered: vi.fn(async() => undefined), pendingMessagesForThread: vi.fn(async() => []),
} }));

import { CompletionConsumptionRecorder } from '../../../services/CompletionConsumptionRecorder';
import { ParentInputWaitRecorder } from '../../../services/ParentInputWaitRecorder';
import { markSteerDelivered } from '../../../utils/steerChannel';

// Epic "Stop the silent wake loop" · acceptance S1 asked by Jonathon on 2026-12-23 · review fix R1 (#4567)

async function activeService() {
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  const { AgentJobMessagingModel } = await import('../../../database/models/AgentJobMessagingModel');
  const state = { messages: [] as any[], metadata: { runId: 'existing-run' } as Record<string, any> };
  const getGraph = vi.spyOn(GraphRegistry, 'get').mockReturnValue({ graph: {} as any, state: state as any } as any);
  const service = Object.create(BackendGraphWebSocketService.prototype) as any;
  const key = 'sulla-desktop|parent-thread';
  service.activeAborts = new Map([[key, {}]]);
  service.completionWakeFlights = new Map();
  service.activeCompletionConsumptions = new Map([[key, new CompletionConsumptionRecorder()]]);
  service.parentInputWaitRecorder = new ParentInputWaitRecorder({ log: () => undefined }, () => 1000);
  service.agentInbox = { acknowledgeEntries: vi.fn(async() => undefined), render: (entries: any[]) => entries.map(entry => entry.envelope.body).join('\n\n') };
  service.dispatchToAgent = vi.fn();
  const markDelivered = vi.mocked(AgentJobMessagingModel.markMessagesDelivered);
  markDelivered.mockClear();
  const send = (ids: string[], content = `batch ${ ids.join(',') }`) => service.injectActiveParentInput(
    'sulla-desktop', 'parent-thread', 'orchestrator', content, { source: 'orchestrator', jobMessageIds: ids }, ids);
  const steerIds = () => state.messages.map(message => message.metadata?.jobMessageIds);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  return { service, state, getGraph, send, steerIds, markDelivered, flush };
}

describe('a batch of manager messages never loses its new message to an old one', () => {
  // Story: A manager message that arrives together with an already-delivered one still reaches the worker, and the old one is not re-sent
  // Asked: 2026-12-23 · Source: S1 of the epic acceptance list, review fix R1 ("two messages queued at once")
  // Catches: the whole batch dropped because one id was already delivered (new message lost), or the delivered id injected again (replay loop)
  it('injects only the new message when the batch also holds one an earlier prompt already delivered', async() => {
    const { state, getGraph, send, steerIds, markDelivered, flush } = await activeService();
    expect(await send(['m1'])).toBe(true);
    markSteerDelivered(state.messages[0], 'api_prompt'); // m1 is now in a model prompt

    expect(await send(['m1', 'm2'])).toBe(true);
    await flush();

    expect(steerIds()).toEqual([['m1'], ['m2']]); // m2 injected; m1 not injected a second time
    await vi.waitFor(() => expect(markDelivered).toHaveBeenCalledWith(['m1'], 'parent-thread')); // its source stops re-sending it
    getGraph.mockRestore();
  });

  // Catches: a still-queued (not yet delivered) message hiding the new one riding in the same batch
  it('injects only the new message when the batch also holds one that is still queued', async() => {
    const { state, getGraph, send, steerIds, markDelivered, flush } = await activeService();
    expect(await send(['m1'])).toBe(true); // m1 pending, not delivered yet

    expect(await send(['m1', 'm2'])).toBe(true);
    await flush();

    expect(state.messages).toHaveLength(2);
    expect(steerIds()).toEqual([['m1'], ['m2']]);
    expect(markDelivered).not.toHaveBeenCalled(); // queued is not delivered: nothing acknowledged
    getGraph.mockRestore();
  });

  // Catches: a replay of already-delivered input being injected again
  it('injects nothing and still acknowledges when every id in the batch was already delivered', async() => {
    const { state, getGraph, send, markDelivered, flush } = await activeService();
    await send(['m1', 'm2']);
    markSteerDelivered(state.messages[0], 'api_prompt');

    expect(await send(['m1', 'm2'])).toBe(true);
    await flush();

    expect(state.messages).toHaveLength(1);
    await vi.waitFor(() => expect(markDelivered).toHaveBeenCalledWith(['m1', 'm2'], 'parent-thread'));
    getGraph.mockRestore();
  });

  // Catches: input with no durable id being treated as a replay and silently swallowed
  it('never treats input with no identity as a replay', async() => {
    const { state, getGraph, service, flush } = await activeService();
    const sendAnonymous = () => service.injectActiveParentInput('sulla-desktop', 'parent-thread', 'orchestrator', 'hello', { source: 'orchestrator' }, []);
    expect(await sendAnonymous()).toBe(true);
    markSteerDelivered(state.messages[0], 'api_prompt');
    expect(await sendAnonymous()).toBe(true);
    await flush();
    expect(state.messages).toHaveLength(2);
    getGraph.mockRestore();
  });
});
