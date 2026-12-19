// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  deleteExpiredBatch: vi.fn<() => Promise<number>>(),
  drainExpired:       vi.fn<() => Promise<number>>(),
  touchStates:        vi.fn(),
  sqlStatements:      [] as string[],
}));

vi.mock('../../../database/models/WorkflowCheckpointModel', () => ({
  WorkflowCheckpointModel: { deleteExpiredBatch: mocks.deleteExpiredBatch },
}));

vi.mock('../../../app/Repositories/AgentJobRetentionRepository', () => ({
  AgentJobRetentionRepository: class {
    drainExpired = mocks.drainExpired;
  },
}));

vi.mock('../../../app/Providers/AgentJobServiceProvider', () => ({
  agentJobProvider: { states: { touch: mocks.touchStates } },
}));

vi.mock('../../../database/PostgresClient', () => ({
  postgresClient: {
    query:           vi.fn(async(sql: string) => { mocks.sqlStatements.push(String(sql)); return [] }),
    queryOne:        vi.fn(async(sql: string) => { mocks.sqlStatements.push(String(sql)); return null }),
    queryAll:        vi.fn(async(sql: string) => { mocks.sqlStatements.push(String(sql)); return [] }),
    queryWithResult: vi.fn(async(sql: string) => { mocks.sqlStatements.push(String(sql)); return { rows: [], rowCount: 0 } }),
  },
}));

describe('DatabaseRetentionService after SubjectMemorySentModel removal', () => {
  beforeEach(() => {
    mocks.sqlStatements.length = 0;
    vi.clearAllMocks();
  });

  // Story: DatabaseRetentionService drains multiple 250-row workflow_checkpoints batches and expired agent jobs without touching subject_memory.sent
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC2)
  // Catches: broken batch draining loop, skipped agentJobs cleanup, or lingering SubjectMemorySentModel calls
  it('drains workflow_checkpoints across multiple 250-row batches and drains expired agent jobs', async() => {
    mocks.deleteExpiredBatch
      .mockResolvedValueOnce(250)
      .mockResolvedValueOnce(250)
      .mockResolvedValueOnce(42);
    mocks.drainExpired.mockResolvedValueOnce(3);

    const { DatabaseRetentionService } = await import('../../../services/DatabaseRetentionService');
    await (new DatabaseRetentionService() as any).runOnce();

    expect(mocks.deleteExpiredBatch).toHaveBeenCalledTimes(3);
    expect(mocks.drainExpired).toHaveBeenCalledOnce();
    expect(mocks.touchStates).toHaveBeenCalledOnce();
    expect(mocks.sqlStatements.filter(sql => /subject_memory/i.test(sql))).toEqual([]);
  });

  // Story: Retention does not emit unnecessary state invalidations when zero agent jobs expired
  // Asked: 2026-12-17 · Source: FEATURE-remove-remaining-v7-code.md & ACCEPTANCE-remove-remaining-v7-code.md (AC2)
  // Catches: spurious state touches on empty retention passes
  it('stops after a single partial checkpoint batch and skips touching agent job state when none expired', async() => {
    mocks.deleteExpiredBatch.mockResolvedValueOnce(0);
    mocks.drainExpired.mockResolvedValueOnce(0);

    const { DatabaseRetentionService } = await import('../../../services/DatabaseRetentionService');
    await (new DatabaseRetentionService() as any).runOnce();

    expect(mocks.deleteExpiredBatch).toHaveBeenCalledTimes(1);
    expect(mocks.drainExpired).toHaveBeenCalledOnce();
    expect(mocks.touchStates).not.toHaveBeenCalled();
  });
});
