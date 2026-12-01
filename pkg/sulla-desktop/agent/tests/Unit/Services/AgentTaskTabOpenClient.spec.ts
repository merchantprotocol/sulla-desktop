// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentTaskTabOpenClient, type AgentTaskTabOpenIpc } from '@pkg/pages/chat/services/AgentTaskTabOpenClient';

describe('AgentTaskTabOpenClient', () => {
  it('opens a task thread by its durable job identity without requiring its parent chat', async() => {
    // risk: history opens must still succeed after the parent chat closes.
    const invoke = vi.fn(async(channel: string) => {
      if (channel === 'agents:task-for-thread') return { jobId: 'job-1', taskIndex: 3, parentThreadId: null };
      if (channel === 'agents:open-job-in-tab') return true;
      return null;
    });
    const client = new AgentTaskTabOpenClient({ invoke } as AgentTaskTabOpenIpc);

    await expect(client.open({ threadId: 'worker-thread' })).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('agents:open-job-in-tab', 'job-1', '', 3);
  });

  it('opens a retained graph thread as a separate view when the job row has expired', async() => {
    // risk: job retention must not make older sub-agent conversation logs inaccessible.
    const invoke = vi.fn(async(channel: string) => {
      if (channel === 'agents:task-for-thread') return { threadId: 'old-thread', agentId: 'claude-code-worker', title: 'Old run' };
      if (channel === 'agents:open-thread-in-tab') return true;
      return null;
    });
    const client = new AgentTaskTabOpenClient({ invoke } as AgentTaskTabOpenIpc);

    await expect(client.open({ threadId: 'old-thread' })).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('agents:open-thread-in-tab', 'old-thread', 'claude-code-worker', 'Old run');
  });

  it('leaves ordinary history threads on the existing chat rehydrate path', async() => {
    // risk: clicking a normal chat in History must not create a read-only agent tab.
    const invoke = vi.fn().mockResolvedValue(null);
    const client = new AgentTaskTabOpenClient({ invoke } as AgentTaskTabOpenIpc);

    await expect(client.open({ threadId: 'regular-chat' })).resolves.toBe(false);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
