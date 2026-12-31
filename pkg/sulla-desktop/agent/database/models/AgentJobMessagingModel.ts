// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { agentJobProvider } from '../../app/Providers/AgentJobServiceProvider';
import type { AgentJobMessagingRepository } from '../../app/Repositories/AgentJobMessagingRepository';

export interface AgentJobTaskTarget {
  jobId:          string;
  taskIndex:      number;
  jobStatus:      string;
  taskStatus:     string;
  threadId?:      string;
  parentChannel?:  string;
  parentThreadId?: string;
  label?:          string;
  agentId?:        string;
  spawnMode?:      'sync' | 'async';
  parentJobId?:    string | null;
}

export type AgentJobMessageKind = 'orchestrator' | 'decision' | 'decision-fyi';

export interface AgentJobMessage {
  id:         string;
  jobId:      string;
  taskIndex:  number;
  message:    string;
  messageKind?: AgentJobMessageKind;
  createdAt:  number;
  deliveredAt?:  number;
}

export interface AgentJobCheckin {
  step:         string;
  summary:      string;
  filesTouched: string[];
  blockers:     string[];
  percent?:     number;
  createdAt:    number;
}

export interface AgentJobCheckinReceipt {
  target:          AgentJobTaskTarget;
  checkin:         AgentJobCheckin;
  blockersChanged: boolean;
}

export interface AgentJobTaskTelemetry {
  latestCheckin: AgentJobCheckin | null;
  checkins:      AgentJobCheckin[];
  undeliveredMessages: number;
  /** Latest delivery time of any orchestrator message to this task; resolves an earlier blocker. */
  lastMessageDeliveredAt?: number | null;
}

export class AgentJobMessagingModel {
  static readonly taskForThread = (
    ...args: Parameters<AgentJobMessagingRepository['taskForThread']>
  ): ReturnType<AgentJobMessagingRepository['taskForThread']> =>
    agentJobProvider.messaging.taskForThread(...args);

  static readonly targetsForJob = (
    ...args: Parameters<AgentJobMessagingRepository['targetsForJob']>
  ): ReturnType<AgentJobMessagingRepository['targetsForJob']> =>
    agentJobProvider.messaging.targetsForJob(...args);

  static readonly queueMessage = (
    ...args: Parameters<AgentJobMessagingRepository['queueMessage']>
  ): ReturnType<AgentJobMessagingRepository['queueMessage']> =>
    agentJobProvider.messaging.queueMessage(...args);

  static readonly pendingMessagesForThread = (
    ...args: Parameters<AgentJobMessagingRepository['pendingMessagesForThread']>
  ): ReturnType<AgentJobMessagingRepository['pendingMessagesForThread']> =>
    agentJobProvider.messaging.pendingMessagesForThread(...args);

  static readonly messagesForTask = (
    ...args: Parameters<AgentJobMessagingRepository['messagesForTask']>
  ): ReturnType<AgentJobMessagingRepository['messagesForTask']> =>
    agentJobProvider.messaging.messagesForTask(...args);

  static readonly markMessagesDelivered = (
    ...args: Parameters<AgentJobMessagingRepository['markMessagesDelivered']>
  ): ReturnType<AgentJobMessagingRepository['markMessagesDelivered']> =>
    agentJobProvider.messaging.markMessagesDelivered(...args);

  static readonly appendCheckin = (
    ...args: Parameters<AgentJobMessagingRepository['appendCheckin']>
  ): ReturnType<AgentJobMessagingRepository['appendCheckin']> =>
    agentJobProvider.messaging.appendCheckin(...args);

  static readonly appendRemoteCheckin = (
    ...args: Parameters<AgentJobMessagingRepository['appendRemoteCheckin']>
  ): ReturnType<AgentJobMessagingRepository['appendRemoteCheckin']> =>
    agentJobProvider.messaging.appendRemoteCheckin(...args);

  static readonly telemetryForJob = (
    ...args: Parameters<AgentJobMessagingRepository['telemetryForJob']>
  ): ReturnType<AgentJobMessagingRepository['telemetryForJob']> =>
    agentJobProvider.messaging.telemetryForJob(...args);

  static readonly latestTelemetryForJobs = (
    ...args: Parameters<AgentJobMessagingRepository['latestTelemetryForJobs']>
  ): ReturnType<AgentJobMessagingRepository['latestTelemetryForJobs']> =>
    agentJobProvider.messaging.latestTelemetryForJobs(...args);
}
