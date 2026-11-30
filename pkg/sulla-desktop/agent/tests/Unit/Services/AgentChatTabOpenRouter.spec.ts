// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import type { AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';
import { AgentTaskTabMetadataProjector } from '../../../services/AgentTaskTabMetadataProjector';
import { AgentChatTabOpenRouter, type AgentChatTabOpenPorts } from '@pkg/pages/AgentChatTabOpenRouter';

class AgentChatTabOpenHarness implements AgentChatTabOpenPorts {
  readonly tabsList: BrowserTab[] = [];
  readonly created: string[] = [];
  readonly focused: string[] = [];
  readonly persisted: Array<{ tabId: string; threadId: string }> = [];
  readonly updated: Array<{ tabId: string; metadata: NonNullable<BrowserTab['agentChat']> }> = [];

  tabs(): readonly BrowserTab[] { return this.tabsList; }

  createTab(url: string, options: { mode: 'chat'; title: string; agentChat: NonNullable<BrowserTab['agentChat']> }): BrowserTab {
    const tab = { id: `tab-${ this.created.length + 1 }`, url, mode: options.mode, title: options.title, agentChat: options.agentChat } as BrowserTab;
    this.tabsList.push(tab);
    this.created.push(tab.id);
    return tab;
  }

  updateTab(tabId: string, patch: { title?: string; agentChat: NonNullable<BrowserTab['agentChat']> }): void {
    const tab = this.tabsList.find(candidate => candidate.id === tabId);
    if (!tab) throw new Error(`Unknown tab ${ tabId }`);
    Object.assign(tab, patch);
    this.updated.push({ tabId, metadata: patch.agentChat });
  }

  persistThreadId(tabId: string, threadId: string): void { this.persisted.push({ tabId, threadId }); }
  focusTab(tabId: string): void { this.focused.push(tabId); }
}

const command = {
  threadId: 'worker-thread', agentId: 'codex-sol-worker', agentName: 'Worker',
  contractId: 'job-1#2', jobId: 'job-1', taskIndex: 2,
  status: 'running' as const, finishedAt: null, readOnly: false, finishNote: null, focus: true,
};

describe('AgentChatTabOpenRouter', () => {
  it('coalesces two fast opens, creates one contract tab, and focuses it', async() => {
    // risk: a double-click must not create two visible agent tabs.
    const ports = new AgentChatTabOpenHarness();
    const router = new AgentChatTabOpenRouter(ports);

    const [first, second] = await Promise.all([router.open(command), router.open(command)]);

    expect(first?.id).toBe(second?.id);
    expect(ports.created).toEqual(['tab-1']);
    expect(ports.focused).toEqual(['tab-1']);
    expect(ports.tabsList[0].agentChat?.contractId).toBe('job-1#2');
    expect(ports.persisted).toEqual([{ tabId: 'tab-1', threadId: 'worker-thread' }]);
  });

  it('reuses and focuses an existing contract tab on a later click', async() => {
    // risk: repeated opens should focus the original history surface, not fork a tab.
    const ports = new AgentChatTabOpenHarness();
    const router = new AgentChatTabOpenRouter(ports);
    const existing = await router.open(command);

    const reopened = await router.open(command);

    expect(reopened?.id).toBe(existing?.id);
    expect(ports.created).toHaveLength(1);
    expect(ports.focused).toEqual(['tab-1', 'tab-1']);
    expect(ports.updated).toHaveLength(1);
  });

  it('keeps a task tab read-only with the finish note when live state becomes terminal', async() => {
    // risk: a task that finishes while open must immediately stop accepting sends.
    const ports = new AgentChatTabOpenHarness();
    const router = new AgentChatTabOpenRouter(ports, new AgentTaskTabMetadataProjector(() => 'Nov 30 at 4 PM'));
    await router.open(command);

    router.updateTaskStates([{
      jobId: 'job-1', taskIndex: 2, taskStatus: 'completed', endedAt: new Date(500).toISOString(), canMessage: false,
    } as AgentStateRow], 2);
    router.updateTaskStates([{
      jobId: 'job-1', taskIndex: 2, taskStatus: 'running', endedAt: null, canMessage: true,
    } as AgentStateRow], 1);

    expect(ports.tabsList[0].agentChat).toMatchObject({
      status: 'completed', finishedAt: new Date(500).toISOString(), readOnly: true,
      finishNote: 'This agent finished completed at Nov 30 at 4 PM',
    });
  });

  it('opens an expired-job thread as a read-only tab without inventing job metadata', async() => {
    // risk: retained historical logs must remain viewable after their job rows expire.
    const ports = new AgentChatTabOpenHarness();
    const router = new AgentChatTabOpenRouter(ports);

    await router.open({ threadId: 'retained-thread', agentId: 'codex-sol-worker', contractId: 'thread:retained-thread', readOnly: true, focus: true });

    const metadata = ports.tabsList[0].agentChat!;
    expect(metadata).toMatchObject({ threadId: 'retained-thread', contractId: 'thread:retained-thread', readOnly: true, finishNote: null });
    expect(metadata.jobId).toBeUndefined();
    expect(metadata.taskIndex).toBeUndefined();
    expect(ports.focused).toEqual(['tab-1']);
  });
});
