// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcRenderer: {} }));

import { StorageRetentionSettingsClient, type StorageRetentionSettingsIpcInvoker } from '@pkg/agent/services/StorageRetentionSettingsClient';
import {
  AGENT_TRANSCRIPT_STORAGE_USAGE_CHANNEL,
  STORAGE_RETENTION_SETTINGS_CATEGORIES,
  type AgentTranscriptStorageUsage,
  type StorageRetentionPolicyUpdateInput,
  type StorageRetentionPolicyUpdateResult,
  type StorageRetentionStatusView,
} from '@pkg/shared/storageRetentionSettingsContract';
import type { IpcHandleRegistrar } from '@pkg/main/startup/MainProcessIpcContext';
import {
  StorageRetentionSettingsIpc,
  type StorageRetentionEnginePolicy,
  type StorageRetentionSettingsPort,
} from '@pkg/main/storageRetention/StorageRetentionSettingsIpc';

type RetentionState = { version: 1; policy: StorageRetentionEnginePolicy; lastRun: unknown | null };
type IpcHandler = (...args: any[]) => any;

class InMemoryIpc implements Pick<IpcHandleRegistrar, 'handle'>, StorageRetentionSettingsIpcInvoker {
  private readonly handlers = new Map<string, IpcHandler>();

  handle(channel: string, listener: IpcHandler): void {
    this.handlers.set(channel, listener);
  }

  registeredChannels(): string[] {
    return [...this.handlers.keys()];
  }

  invoke(channel: 'storage-retention:get-status'): Promise<StorageRetentionStatusView>;
  invoke(channel: 'storage-retention:update-policy', input: StorageRetentionPolicyUpdateInput): Promise<StorageRetentionPolicyUpdateResult>;
  invoke(channel: typeof AGENT_TRANSCRIPT_STORAGE_USAGE_CHANNEL): Promise<AgentTranscriptStorageUsage>;
  async invoke(
    channel: 'storage-retention:get-status' | 'storage-retention:update-policy' | typeof AGENT_TRANSCRIPT_STORAGE_USAGE_CHANNEL,
    input?: StorageRetentionPolicyUpdateInput,
  ): Promise<StorageRetentionStatusView | StorageRetentionPolicyUpdateResult | AgentTranscriptStorageUsage> {
    const handler = this.handlers.get(channel);
    if (!handler) throw new Error(`IPC handler not registered: ${channel}`);
    return handler({}, input);
  }
}

class FakeStorageRetention implements StorageRetentionSettingsPort {
  readonly updates: StorageRetentionEnginePolicy[] = [];

  constructor(readonly state: RetentionState) {}

  async getState(): Promise<RetentionState> {
    return structuredClone(this.state);
  }

  async updatePolicy(input: unknown): Promise<StorageRetentionEnginePolicy> {
    const policy = structuredClone(input as StorageRetentionEnginePolicy);
    this.updates.push(policy);
    this.state.policy = policy;
    return structuredClone(policy);
  }
}

class RejectingStorageRetention extends FakeStorageRetention {
  async updatePolicy(_input: unknown): Promise<StorageRetentionEnginePolicy> {
    throw new Error('synthetic save failure');
  }
}

const policyFixture = (): StorageRetentionEnginePolicy => {
  const categories = {} as StorageRetentionEnginePolicy['categories'];
  for (const category of STORAGE_RETENTION_SETTINGS_CATEGORIES) {
    categories[category] = {
      automatic: category !== 'docker-logs' && category !== 'postgres',
      maxAgeDays: category === 'docker-logs' || category === 'postgres' ? null : 7,
      maxBytes: category === 'docker-logs' || category === 'postgres' ? null : 1024,
    };
  }
  return { version: 1, categories };
};

const receiptFixture = (): Record<string, unknown> => ({
  runId: 'run-private-id',
  trigger: 'hourly',
  startedAt: '2026-12-04T08:00:00.000Z',
  finishedAt: '2026-12-04T08:00:01.000Z',
  status: 'completed',
  pressureTier: 'normal',
  disk: { status: 'measured', totalBytes: 1000, freeBytes: 300, usedPercent: 70 },
  categories: {
    'conversation-logs': {
      status: 'measured',
      adapterId: 'diagnostic-log-retention',
      operation: 'diagnostic-log-writer',
      usage: {
        status: 'measured',
        usedBytes: 300,
        safelyReclaimableBytes: 50,
        protectedBytes: 250,
        observedAt: '2026-12-04T08:00:00.500Z',
        blockers: [],
      },
      cleanupStatus: 'not-requested',
      localPath: '/private/fixture-only/path',
    },
    'docker-logs': {
      status: 'measured',
      adapterId: 'docker-log-retention',
      operation: 'diagnostic-log-writer',
      cleanupStatus: 'not-requested',
    },
  },
  fairnessCursor: 'conversation-logs',
  adapterCursors: { 'conversation-logs': 'private-cursor' },
  cleanupSummary: [{
    category: 'conversation-logs',
    adapterId: 'diagnostic-log-retention',
    operation: 'diagnostic-log-writer',
    planId: 'private-plan-id',
    status: 'completed',
    targetCount: 1,
    estimatedReclaimableBytes: 50,
    removedBytes: 50,
    guestFreeSpaceDeltaBytes: 45,
    skippedCount: 0,
    blockerCodes: [],
    path: '/private/fixture-only/summary-path',
  }],
});

const setup = (port?: StorageRetentionSettingsPort) => {
  const ipc = new InMemoryIpc();
  new StorageRetentionSettingsIpc(port).register(ipc);
  return { ipc, client: new StorageRetentionSettingsClient(ipc) };
};

const stateFixture = (): RetentionState => ({ version: 1, policy: policyFixture(), lastRun: receiptFixture() });

describe('StorageRetentionSettingsIpc', () => {
  it('returns a path-free aggregate status and exposes only status and policy update channels', async() => {
    // risk: privacy and destructive controls; a renderer must receive aggregates and the last receipt, never owner paths or a delete endpoint
    const { ipc, client } = setup(new FakeStorageRetention(stateFixture()));

    const status = await client.getStatus();

    expect(ipc.registeredChannels().sort()).toEqual([
      'storage-retention:get-status',
      'storage-retention:update-policy',
    ]);
    expect(status.available).toBe(true);
    expect(status.categories['conversation-logs']).toMatchObject({
      automationStatus: 'enabled',
      policy: { maxAgeDays: 7, maxBytes: 1024 },
      usage: { status: 'measured', usedBytes: 300, safelyReclaimableBytes: 50, protectedBytes: 250 },
    });
    expect(status.categories['docker-logs'].automationStatus).toBe('disabled');
    expect(status.categories.scratch).toMatchObject({
      automationStatus: 'unavailable',
      usage: { status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null },
    });
    expect(status.lastReceipt).toMatchObject({ status: 'completed', trigger: 'hourly', cleanupSummary: [{ removedBytes: 50 }] });
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain('/private/fixture-only');
    expect(serialized).not.toContain('private-plan-id');
    expect(serialized).not.toContain('private-cursor');
    expect(status.lastReceipt).not.toHaveProperty('runId');
  });

  it('merges valid limit patches while preserving the engine-owned automatic flag and untouched limits', async() => {
    // risk: data accuracy and irreversible cleanup; renderer updates must never enable automation or reset other category limits
    const retention = new FakeStorageRetention(stateFixture());
    const { client } = setup(retention);

    const result = await client.updatePolicy({ categories: {
      'conversation-logs': { maxAgeDays: 21 },
      'docker-logs': { maxBytes: 0 },
    } });

    expect(result.ok).toBe(true);
    expect(retention.updates).toHaveLength(1);
    expect(retention.updates[0].categories['conversation-logs']).toEqual({ automatic: true, maxAgeDays: 21, maxBytes: 1024 });
    expect(retention.updates[0].categories['docker-logs']).toEqual({ automatic: false, maxAgeDays: null, maxBytes: 0 });
    expect(retention.updates[0].categories.scratch).toEqual({ automatic: true, maxAgeDays: 7, maxBytes: 1024 });
    expect(result).toMatchObject({ ok: true, status: { categories: { 'conversation-logs': { policy: { maxAgeDays: 21 } }, 'docker-logs': { automationStatus: 'disabled' } } } });
  });

  it.each([
    ['empty categories', { categories: {} }],
    ['unknown category', { categories: { filesystem: { maxAgeDays: 10 } } }],
    ['zero age', { categories: { scratch: { maxAgeDays: 0 } } }],
    ['fractional age', { categories: { scratch: { maxAgeDays: 1.5 } } }],
    ['oversized age', { categories: { scratch: { maxAgeDays: 3651 } } }],
    ['negative size', { categories: { scratch: { maxBytes: -1 } } }],
    ['unsafe integer size', { categories: { scratch: { maxBytes: Number.MAX_SAFE_INTEGER + 1 } } }],
    ['null size', { categories: { scratch: { maxBytes: null } } }],
    ['engine-owned automation flag', { categories: { scratch: { automatic: false, maxAgeDays: 10 } } }],
    ['empty category patch', { categories: { scratch: {} } }],
    ['unexpected top-level field', { categories: { scratch: { maxAgeDays: 10 } }, delete: true }],
  ])('rejects %s before the retention port is updated', async(_label, input) => {
    // risk: irreversible cleanup; malformed renderer input must not alter the policy or turn cleanup on
    const retention = new FakeStorageRetention(stateFixture());
    const { client } = setup(retention);

    const result = await client.updatePolicy(input as StorageRetentionPolicyUpdateInput);

    expect(result).toMatchObject({ ok: false, error: 'invalid-policy' });
    expect(retention.updates).toEqual([]);
  });

  it('serializes concurrent patches so one save cannot erase another', async() => {
    // risk: data accuracy and cleanup safety; overlapping saves to separate fields must preserve both user edits
    const retention = new FakeStorageRetention(stateFixture());
    const { client } = setup(retention);

    const results = await Promise.all([
      client.updatePolicy({ categories: { scratch: { maxAgeDays: 14 } } }),
      client.updatePolicy({ categories: { scratch: { maxBytes: 4096 } } }),
    ]);

    expect(results.every(result => result.ok)).toBe(true);
    expect(retention.state.policy.categories.scratch).toEqual({ automatic: true, maxAgeDays: 14, maxBytes: 4096 });
  });

  it('reports an update failure without claiming the requested limits were saved', async() => {
    // risk: data accuracy and cleanup safety; a failed policy write must not be acknowledged as persisted
    const retention = new RejectingStorageRetention(stateFixture());
    const { client } = setup(retention);

    const result = await client.updatePolicy({ categories: { scratch: { maxAgeDays: 14 } } });

    expect(result).toMatchObject({ ok: false, error: 'update-failed', status: { available: true, categories: { scratch: { policy: { maxAgeDays: 7 } } } } });
    expect(retention.state.policy.categories.scratch.maxAgeDays).toBe(7);
  });

  it('reports unavailable state as unknown, not zero, until a retention port is composed', async() => {
    // risk: data accuracy; a missing service must not claim an empty store or a zero-byte measurement
    const { client } = setup();

    const status = await client.getStatus();
    const result = await client.updatePolicy({ categories: { scratch: { maxAgeDays: 14 } } });

    expect(status).toMatchObject({
      available: false,
      categories: { scratch: { automationStatus: 'unavailable', policy: null, usage: { status: 'unknown', usedBytes: null, safelyReclaimableBytes: null } } },
      lastReceipt: null,
    });
    expect(result).toMatchObject({ ok: false, error: 'unavailable', status: { available: false } });
  });
});
