// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/services/AgentTabOpener', () => ({ sendAgentCommand: vi.fn(() => false) }));
// The Electron-backed hidden Files surface service is not available in unit tests; record surface closes instead.
const surfaces = vi.hoisted(() => ({ present: true, closed: [] as string[] }));
vi.mock('@pkg/main/filesSurface/FilesSurfaceService', () => ({
  FilesSurfaceService: {
    // Teardown must only use an existing service; constructing it needs Electron's app (#5077).
    getInstance: () => { throw new Error('teardown constructed FilesSurfaceService') },
    existingInstance: () => (surfaces.present ? { closeCaller: (id: string) => { surfaces.closed.push(id); return 1 } } : undefined),
  },
}));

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

// Story: S5 a hidden Files surface lives only as long as the agent task that opened it
// Asked: 2026-12-31 · Source: QA path epic CI (agent-tests-full red on 2c73bb0e, fixed by #5077)
// Catches: teardown constructing the Electron-backed surface service in a process with no surfaces, or closing a sibling task's surfaces
describe('agent chat tab closer · hidden Files surfaces', () => {
  beforeEach(() => { surfaces.present = true; surfaces.closed.length = 0; });

  it('closes only the returning task\'s surfaces (jobId#index and its thread)', () => {
    // risk: custody (sibling task's surfaces must stay open)
    const multi = job('hidden', [task(), task({ threadId: 'thread-b' })], 'job-9');
    expect(AgentChatTabCloser.closeFilesSurfaces(multi, 1)).toBe(2);
    expect([...surfaces.closed].sort()).toEqual(['job-9#1', 'thread-b']);
  });

  it('is a no-op when no surface service exists, and never constructs one', () => {
    // risk: data accuracy (task settlement must not throw outside Electron)
    surfaces.present = false;
    expect(AgentChatTabCloser.closeFilesSurfaces(job('hidden', [task()]), 0)).toBe(0);
    expect(() => new AgentChatTabCloser(vi.fn(() => true), () => new AgentForegroundTabLease({ now: () => 1 }, quiet)).closeTask(job('tab', [task()]), 0, 'returned')).not.toThrow();
    expect(surfaces.closed).toEqual([]);
  });
});
