// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  CHAT_HEARTBEAT_DEFAULT_MAX_MINUTES,
  type ActiveChatHeartbeatView, type ChatHeartbeatConfig, type ChatHeartbeatContract, type ChatHeartbeatStopReason,
} from '@pkg/shared/chatHeartbeat';
import type { ChatHeartbeatRecord, ChatHeartbeatRecordStore } from '@pkg/agent/app/Repositories/ChatHeartbeatRepository';
import type { ChatHeartbeatRoute } from '@pkg/agent/services/ChatHeartbeatAuthority';

import type { IpcController, IpcRegistrar } from './ipc/IpcController';

/** The slice of the heartbeat admin service Live Agents needs. */
export interface HeartbeatAdminPort {
  listActive(): ActiveChatHeartbeatView[] | Promise<ActiveChatHeartbeatView[]>;
  turnOff(threadId: string, reason: ChatHeartbeatStopReason): unknown;
  /** Fires on any heartbeat change in any chat; returns an unsubscribe. */
  onAnyChange?(listener: () => void): () => void;
}

export type HeartbeatAdminListResult = { success: true; heartbeats: ActiveChatHeartbeatView[] } | { success: false; error: string };
export type HeartbeatAdminTurnOffResult = { success: true } | { success: false; error: string };

/** Live Agents' cross-chat heartbeat list and one-click turn-off. */
export class HeartbeatAdminIpcController implements IpcController {
  static readonly STOP_REASON: ChatHeartbeatStopReason = 'turned_off_live_agents';

  static readonly CHANGED_CHANNEL = 'heartbeats-admin:changed';

  constructor(private readonly ipc: IpcRegistrar, private readonly portFactory: () => HeartbeatAdminPort,
    private readonly broadcast: (channel: string) => void) {}

  register(): void {
    this.portFactory().onAnyChange?.(() => this.broadcast(HeartbeatAdminIpcController.CHANGED_CHANNEL));
    this.ipc.handle('heartbeats-admin:list', () => this.list());
    this.ipc.handle('heartbeats-admin:turn-off', (_event, input: { threadId?: unknown } | undefined) => this.turnOff(input));
  }

  async list(): Promise<HeartbeatAdminListResult> {
    try {
      return { success: true, heartbeats: await this.portFactory().listActive() };
    } catch (error) {
      return { success: false, error: `Couldn't list heartbeats: ${ this.message(error) }` };
    }
  }

  async turnOff(input: { threadId?: unknown } | undefined): Promise<HeartbeatAdminTurnOffResult> {
    const threadId = typeof input?.threadId === 'string' ? input.threadId.trim() : '';
    if (!threadId) return { success: false, error: 'threadId is required' };
    try {
      await this.portFactory().turnOff(threadId, HeartbeatAdminIpcController.STOP_REASON);
      return { success: true };
    } catch (error) {
      return { success: false, error: `Couldn't turn off the heartbeat: ${ this.message(error) }` };
    }
  }

  private message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

interface SchedulerAdminDependencies {
  records: Pick<ChatHeartbeatRecordStore, 'all'>;
  configure(threadId: string, config: Partial<ChatHeartbeatConfig>, resolveRoute: () => Promise<ChatHeartbeatRoute>): Promise<unknown>;
  route(threadId: string, channel: string): Promise<ChatHeartbeatRoute>;
  taskLabel(jobId: string, taskIndex: number): Promise<{ label?: string; agentId?: string } | null>;
  now(): number;
}

/**
 * TEMPORARY adapter over the existing scheduler until ChatHeartbeatAdminService
 * (hb/contract-core) lands. Reads persisted heartbeat records and turns one off
 * through the scheduler's normal configure path.
 */
export class SchedulerHeartbeatAdminAdapter implements HeartbeatAdminPort {
  constructor(private readonly deps: SchedulerAdminDependencies) {}

  async listActive(): Promise<ActiveChatHeartbeatView[]> {
    const now = this.deps.now();
    const active = (await this.deps.records.all()).filter(record => record.enabled && record.intervalMinutes !== null
      && (record.expiresAt === null || record.expiresAt > now));
    const views = await Promise.all(active.map(record => this.view(record)));
    return views.sort((a, b) => a.expiresAt - b.expiresAt);
  }

  async turnOff(threadId: string, reason: ChatHeartbeatStopReason): Promise<unknown> {
    const record = (await this.deps.records.all()).find(entry => entry.threadId === threadId);
    if (!record?.enabled) throw new Error('This heartbeat is no longer running.');
    return this.deps.configure(threadId, { intervalMinutes: null, setBy: 'human', stopReason: reason },
      () => this.deps.route(threadId, record.channel || 'sulla-desktop'));
  }

  private async view(record: ChatHeartbeatRecord): Promise<ActiveChatHeartbeatView> {
    const contract: ChatHeartbeatContract = record.contract
      ?? { done: '', maxMinutes: CHAT_HEARTBEAT_DEFAULT_MAX_MINUTES, legacy: true };
    const startedAt = record.startedAt ?? record.changedAt;
    const task = record.target
      ? await this.deps.taskLabel(record.target.jobId, record.target.taskIndex).catch(() => null)
      : null;

    return {
      threadId:        record.threadId,
      label:           task?.label || `Chat ${ record.threadId.slice(-8) }`,
      agentId:         task?.agentId ?? null,
      ownerJobId:      record.target?.jobId ?? null,
      ownerTaskIndex:  record.target?.taskIndex ?? null,
      setBy:           record.setBy ?? 'human',
      contract,
      intervalMinutes: record.intervalMinutes ?? 0,
      startedAt,
      expiresAt:       record.expiresAt ?? startedAt + contract.maxMinutes * 60_000,
      nextAt:          record.nextAt,
    };
  }
}
