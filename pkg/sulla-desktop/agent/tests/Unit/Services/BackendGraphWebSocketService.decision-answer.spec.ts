// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));

describe('BackendGraphWebSocketService decision-answer admission', () => {
  afterEach(() => vi.restoreAllMocks());

  it('admits a top-level chat answer when its synthetic asker id has no task row', async() => {
    // risk: user communication — the synthetic chat id must not make an ordinary answer fail delegated-task verification.
    const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
    const { AgentJobTaskStatusPolicy } = await import('../../../services/AgentJobTaskStatusPolicy');
    const { decisionService } = await import('../../../services/DecisionService');
    const { agentJobProvider } = await import('../../../app/Providers/AgentJobServiceProvider');
    const record = {
      id: 'root-question', conversationId: 'root-thread', channel: 'sulla-desktop', kind: 'question',
      status: 'pending', answeredBy: { kind: 'human' }, answerDelivery: 'queued',
      requestedBy: { agentId: 'sulla-desktop', jobId: 'chat-root-thread', taskIndex: 0 },
      payload: { askerTaskIndex: '0' },
    } as any;
    vi.spyOn(decisionService, 'find').mockResolvedValue(record);
    const findTask = vi.spyOn(agentJobProvider.jobs, 'findByTaskThread').mockResolvedValue(undefined);
    const service = Object.assign(Object.create(BackendGraphWebSocketService.prototype), {
      decisionAnswerTaskPolicy: new AgentJobTaskStatusPolicy(),
    }) as any;

    await expect(service.decisionAnswerAdmitsOrdinaryInput('sulla-desktop', 'root-thread', record.id)).resolves.toBe(true);
    expect(findTask).toHaveBeenCalledExactlyOnceWith('root-thread');
  });
});
