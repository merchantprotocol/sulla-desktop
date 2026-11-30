// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type AgentTaskTranscriptStatus = 'queued' | 'running' | 'parked' | 'blocked' | 'completed' | 'error' | 'failed' | 'stopped' | 'lost' | 'unknown';

/** Use jobId/taskIndex for a registered task, or threadId for a retained log after job pruning. */
export interface AgentTaskTranscriptPageRequest {
  jobId?: string;
  taskIndex?: number;
  threadId?: string;
  before?: string;
  limit?: number;
}

export interface AgentTaskTranscriptPayloadRequest {
  jobId?: string;
  taskIndex?: number;
  threadId?: string;
  entryId: string;
}

export interface AgentTaskTranscriptTask {
  jobId: string;
  taskIndex: number;
  threadId: string;
  agentId: string;
  label: string;
  status: AgentTaskTranscriptStatus;
  live: boolean;
  finishedAt: string | null;
  parentJobId: string | null;
  parentTaskIndex: number | null;
}

export interface AgentTaskTranscriptTool {
  callId: string;
  name: string;
  argsPreview: string;
  resultPreview: string;
  status: 'ok' | 'error' | 'running';
  durationMs: number | null;
  hasMore: boolean;
}

export interface AgentTaskTranscriptEntry {
  id: string;
  ts: string;
  kind: 'brief' | 'user' | 'assistant' | 'thinking' | 'tool' | 'checkin' | 'steer' | 'result';
  text?: string;
  tool?: AgentTaskTranscriptTool;
}

export interface AgentTaskTranscriptNotice {
  kind: 'missing-log' | 'partial-log' | 'truncated';
  text: string;
}

export interface AgentTaskTranscriptPage {
  task: AgentTaskTranscriptTask;
  entries: AgentTaskTranscriptEntry[];
  olderCursor: string | null;
  notices: AgentTaskTranscriptNotice[];
}

export interface AgentTaskTranscriptSortKey {
  timestamp: number;
  id: string;
}
