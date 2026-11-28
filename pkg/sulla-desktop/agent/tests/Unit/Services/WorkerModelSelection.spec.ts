// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ job: null as any, failure: null as unknown }));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../nodes/ThreadStateStore', () => ({ saveThreadState: async() => {} }));
vi.mock('../../../app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {
  states: {
    mutateJob: async(_jobId: string, mutate: (job: any) => any) => {
      if (f.failure) throw f.failure;
      if (!f.job) return undefined;
      const next = mutate(structuredClone(f.job));
      if (!next) return undefined;
      f.job = structuredClone(next);
      return next;
    },
  },
} }));

import { WorkerModelSelection } from '../../../services/WorkerModelSelection';

const candidate = { provider: 'codex', model: 'gpt-current' };
const state = () => ({ metadata: {
  delegatedJobId: 'job-1', delegatedTaskIndex: 0, delegatedGeneration: 2, threadId: 'current-thread',
} } as any);

describe('WorkerModelSelection.recordInheritedSelection', () => {
  it('skips inactive or unavailable job records but refuses a different live execution', async() => {
    // risk: stale model persistence must not fail a late turn or overwrite another live task.
    const service = new WorkerModelSelection();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      f.job = { jobId: 'job-1', status: 'completed', tasks: [{ status: 'completed', threadId: 'current-thread', generation: 2 }] };
      f.failure = null;
      await expect(service.recordInheritedSelection(state(), candidate)).resolves.toBeUndefined();
      expect(info).toHaveBeenCalledWith(expect.stringContaining('skipped inherited model persistence'));
      expect(f.job.tasks[0].inheritedModel).toBeUndefined();

      f.job = { jobId: 'job-1', status: 'running', tasks: [{ status: 'running', threadId: 'current-thread', generation: 2 }] };
      f.failure = new Error('temporary repository outage');
      await expect(service.recordInheritedSelection(state(), candidate)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not persist inherited model selection'), expect.any(Error));

      f.failure = null;
      f.job = { jobId: 'job-1', status: 'running', tasks: [{ status: 'running', threadId: 'other-thread', generation: 2 }] };
      await expect(service.recordInheritedSelection(state(), candidate)).rejects.toThrow('different live execution');
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });
});
