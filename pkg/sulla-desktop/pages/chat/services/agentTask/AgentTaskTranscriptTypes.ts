// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Renderer copy of the shared `agents:task-transcript` contract. Field names must match
// the main-process reader exactly; previews and payloads arrive already redacted.

export type AgentTaskStatus =
  | 'queued' | 'running' | 'parked' | 'blocked' | 'completed' | 'error' | 'failed' | 'stopped' | 'lost' | 'unknown';

export type AgentTaskTranscriptEntryKind = 'brief' | 'user' | 'assistant' | 'thinking' | 'tool' | 'checkin' | 'steer' | 'result';

export interface AgentTaskTranscriptTool {
  callId:        string;
  name:          string;
  argsPreview:   string;
  resultPreview: string;
  status:        'ok' | 'error' | 'running';
  durationMs:    number | null;
  hasMore:       boolean;
}

export interface AgentTaskTranscriptEntry {
  /** Stable across reads (log byte offset or event id); the dedupe key. */
  id:    string;
  ts:    string;
  kind:  AgentTaskTranscriptEntryKind;
  text?: string;
  tool?: AgentTaskTranscriptTool;
}

export interface AgentTaskTranscriptNotice {
  kind: 'missing-log' | 'partial-log' | 'truncated';
  text: string;
}

export interface AgentTaskTranscriptTask {
  jobId:           string | null;
  taskIndex:       number | null;
  threadId:        string | null;
  agentId:         string | null;
  label:           string | null;
  status:          AgentTaskStatus;
  live:            boolean;
  finishedAt:      string | null;
  parentJobId:     string | null;
  parentTaskIndex: number | null;
}

export interface AgentTaskTranscriptPage {
  task: AgentTaskTranscriptTask;
  /** Oldest to newest within the page. */
  entries:     AgentTaskTranscriptEntry[];
  /** Null when this page reaches the start of the conversation. */
  olderCursor: string | null;
  notices:     AgentTaskTranscriptNotice[];
}

/** Which task a tab shows: a live job task, or (job row expired) only its conversation thread. */
export interface AgentTaskIdentity {
  jobId?:     string;
  taskIndex?: number;
  threadId?:  string;
}

export interface AgentTaskTranscriptRequest extends AgentTaskIdentity {
  before?: string;
  limit?:  number;
}

export interface AgentTaskPayloadRequest extends AgentTaskIdentity {
  entryId: string;
}
