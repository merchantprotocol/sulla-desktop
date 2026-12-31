// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/services/AgentTabOpener', () => ({ sendAgentCommand: vi.fn(() => false) }));
// The Electron-backed hidden Files surface service is not available in unit tests; record surface closes instead.
vi.mock('@pkg/main/filesSurface/FilesSurfaceService', () => ({ FilesSurfaceService: { getInstance: () => ({ closeCaller: () => 0 }) } }));

import { AgentChatTabCloser } from '@pkg/agent/services/AgentChatTabCloser';
import { AgentForegroundTabLease } from '@pkg/agent/services/AgentForegroundTabLease';

const quiet = { info: () => undefined };
const task = (extra: Record<string, unknown> = {}) => ({ threadId: 'thread-a', ...extra });
const job = (visibility: 'tab' | 'hidden', tasks: any[], jobId = 'job-1') => ({ jobId, visibility, tasks }) as any;

// Story: When an agent finishes or I stop it, its chat tab closes and it gives up the front-of-screen slot
// Asked: 2026-12-28 09:22 · Source: Jonathon chat, agent tabs epic brief
// Catches: a tab left open after return/stop, a close for a hidden task that has no tab, a foreground slot never released
describe('agent chat tab closer', () => {
  const setup = () => {
    const send = vi.fn(() => true);
    const lease = new AgentForegroundTabLease({ now: () => 1 }, quiet);
    return { send, lease, closer: new AgentChatTabCloser(send, () => lease) };
  };

  it('closes a tab job by its job id when it returns', () => {
    const { send, closer } = setup();
    expect(closer.closeTask(job('tab', [task()]), 0, 'returned')).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ command: 'close-agent-chat-tab', contractId: 'job-1', threadId: 'thread-a', reason: 'returned' }));
  });

  it('closes a promoted hidden task by jobId#index', () => {
    const { send, closer } = setup();
    expect(closer.closeTask(job('hidden', [task(), task({ threadId: 'thread-b', promotedToTab: true })]), 1, 'returned')).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ contractId: 'job-1#1', threadId: 'thread-b' }));
  });

  it('sends nothing for a plain hidden task, but still frees the foreground slot', () => {
    const { send, lease, closer } = setup();
    lease.request({ holderId: 'job-1', tabId: 'job-1', reason: 'the human must see this now' });
    expect(closer.closeTask(job('hidden', [task()]), 0, 'returned')).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(lease.active()).toBeNull();
  });

  it('return releases the foreground lease so the next agent can take it', () => {
    const { lease, closer } = setup();
    lease.request({ holderId: 'job-1', tabId: 'job-1', reason: 'the human must see this now' });
    closer.closeTask(job('tab', [task()]), 0, 'returned');
    expect(lease.request({ holderId: 'job-2', tabId: 'job-2', reason: 'another demo for the human' }).granted).toBe(true);
  });

  it('stopping a job closes every tab task and releases the lease', () => {
    const { send, lease, closer } = setup();
    lease.request({ holderId: 'job-1', tabId: 'job-1', reason: 'the human must see this now' });
    const multi = job('hidden', [task({ promotedToTab: true }), task({ threadId: 't2' }), task({ threadId: 't3', promotedToTab: true })]);
    expect(closer.closeJob(multi, 'stopped')).toBe(2);
    expect(send.mock.calls.map((c: any[]) => c[0].contractId)).toEqual(['job-1#0', 'job-1#2']);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ reason: 'stopped' }));
    expect(lease.active()).toBeNull();
  });
});
