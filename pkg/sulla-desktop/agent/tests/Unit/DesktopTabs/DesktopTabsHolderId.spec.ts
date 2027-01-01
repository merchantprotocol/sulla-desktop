// SPDX-License-Identifier: GPL-2.0-or-later
// Cross-story holder id unification (epic #4703 R1 fix, PR #4725): a job's foreground leases interoperate
// across desktop_tabs, spawn_agent / promote_to_tab and BrowserTabForegroundPolicy. Since QA path #5040
// tab custody (close/list/read) is per task (jobId#taskIndex) while the foreground lease stays per job (#5047).
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/services/AgentTabOpener', () => ({ sendAgentCommand: vi.fn(() => false) }));
const surfaces = vi.hoisted(() => ({ closeCaller: vi.fn(() => 0) }));
vi.mock('@pkg/main/filesSurface/FilesSurfaceService', () => ({ FilesSurfaceService: { getInstance: () => surfaces, existingInstance: () => surfaces } }));

import { AgentChatTabCloser } from '@pkg/agent/services/AgentChatTabCloser';
import { AgentForegroundTabLease } from '@pkg/agent/services/AgentForegroundTabLease';
import { DesktopTabsWorker } from '@pkg/agent/tools/desktop_tabs/desktop_tabs';
import { DesktopTabService } from '@pkg/main/desktopTabs/DesktopTabService';
import { DesktopTabAuditLog } from '@pkg/main/desktopTabs/DesktopTabAuditLog';

const REASON = 'Show the human the finished result';
const tab = (id: string, over: Record<string, unknown> = {}) => ({ id, kind: 'chat', mode: 'chat', title: id, active: false, openedByAgent: true, lastUsedAt: null, ...over });

function setup() {
  const clock = { now: () => 1_000 };
  const lease = new AgentForegroundTabLease(clock, { info() {} });
  let active = 'human';
  const tabs = [tab('human', { openedByAgent: false }), tab('t-a'), tab('t-b')];
  const strip = {
    list:  async() => ({ tabs: tabs.map(t => ({ ...t, active: t.id === active })) as any, activeTabId: active }),
    focus: vi.fn(async(id: string) => { active = id; return { ok: true }; }),
    close: vi.fn(async() => ({ ok: true })),
  };
  const service = new DesktopTabService(strip, lease, { read: vi.fn() } as any, { close: () => true }, undefined, undefined, new DesktopTabAuditLog({ write: () => undefined }), clock);
  const worker = (name: string, metadata: Record<string, unknown>) => {
    class Tool extends DesktopTabsWorker {
      protected service() { return service; }
      validatedCall(input: Record<string, unknown>) { return this._validatedCall(input); }
    }
    const tool = new Tool();
    tool.name = name;
    tool.setState({ metadata } as any);
    return tool;
  };
  return { lease, worker };
}

// Story: an agent job that borrows the screen through focus_tab gives it back automatically when it returns, and can keep using its own foreground slot
// Asked: 2026-12-28 · Source: epic #4703 R1 review fixes (PR #4725), Jonathon chat Dec 28; identity is per task (jobId#taskIndex) since QA path #5040
// Catches: focus_tab leasing under "job#0" so job return never frees it, or a job's own slot (taken via spawn/browser tab) refused as cap_reached/not_holder
describe('desktop_tabs foreground lease holder is the job, custody is the task', () => {
  const state = { jobId: 'job-42', taskIndex: 0, threadId: 't-1' };

  it('focus_tab leases under the job id, so the job return/stop release frees it, and the task\'s surfaces close', async() => {
    const { lease, worker } = setup();
    const result = await worker('focus_tab', state).validatedCall({ tabId: 't-a', reason: REASON });
    expect(result.successBoolean).toBe(true);
    expect(lease.active()?.holderId).toBe('job-42');
    const send = vi.fn(() => true);
    new AgentChatTabCloser(send, () => lease).closeTask({ jobId: 'job-42', visibility: 'hidden', tasks: [{ threadId: 't-1' }] } as any, 0, 'returned');
    expect(lease.active()).toBeNull();
    // S5: the returning task's hidden Files surfaces close with it.
    expect(surfaces.closeCaller).toHaveBeenCalledWith('job-42#0');
  });

  // spawn_agent (AgentTabPromoter) and browser/tab (BrowserTabForegroundPolicy.holderId) still lease under the bare jobId.
  it('a job already holding a foreground lease (taken by spawn/browser tab under its job id) can switch and restore through the tools', async() => {
    const { lease, worker } = setup();
    lease.request({ holderId: 'job-42', tabId: 'job-42', reason: REASON });
    const focused = await worker('focus_tab', state).validatedCall({ tabId: 't-a', reason: REASON });
    expect(focused.successBoolean).toBe(true);
    expect(lease.active()).toMatchObject({ holderId: 'job-42', tabId: 't-a' });
    const restored = await worker('restore_active_tab', state).validatedCall({});
    expect(restored.successBoolean).toBe(true);
    expect(lease.active()).toBeNull();
  });
});
