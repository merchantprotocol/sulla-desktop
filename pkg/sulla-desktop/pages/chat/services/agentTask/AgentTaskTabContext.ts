// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { computed, type ComputedRef } from 'vue';

import type { AgentTaskIdentity } from './AgentTaskTranscriptTypes';

/** The subset of a tab's `agentChat` metadata this tab reads. Unknown fields are ignored. */
export interface AgentTaskTabMetadata {
  jobId?:      unknown;
  taskIndex?:  unknown;
  threadId?:   unknown;
  contractId?: unknown;
  readOnly?:   unknown;
  finishNote?: unknown;
}

export type AgentTaskTabLookup = (tabId: string) => AgentTaskTabMetadata | null | undefined;

/**
 * Reads which sub-agent task a chat tab shows from the tab's own metadata, reactively.
 * A tab with only a thread id (its job record expired) is always read-only.
 */
export class AgentTaskTabContext {
  readonly identity: ComputedRef<AgentTaskIdentity | null>;
  readonly readOnly: ComputedRef<boolean>;
  readonly finishNote: ComputedRef<string | null>;

  constructor(tabId: string | undefined, lookup: AgentTaskTabLookup, readonly ready: Promise<void> = Promise.resolve()) {
    const metadata = computed(() => tabId ? lookup(tabId) ?? null : null);
    this.identity = computed(() => AgentTaskTabContext.parse(metadata.value));
    this.readOnly = computed(() => {
      const identity = this.identity.value;
      if (!identity) return false;
      return metadata.value?.readOnly === true || !this.canSteer(identity);
    });
    this.finishNote = computed(() => {
      const note = metadata.value?.finishNote;
      return this.identity.value && typeof note === 'string' && note.trim() ? note.trim() : null;
    });
  }

  /** True only for a tab opened on a sub-agent task (agentChat with a job task or an expired job's thread). */
  get active(): boolean { return this.identity.value !== null }

  /** Steering needs the job task; a thread-only tab cannot reach the run. */
  canSteer(identity = this.identity.value): identity is AgentTaskIdentity & { jobId: string; taskIndex: number } {
    return !!identity?.jobId && Number.isInteger(identity.taskIndex) && (identity.taskIndex as number) >= 0;
  }

  static parse(metadata: AgentTaskTabMetadata | null | undefined): AgentTaskIdentity | null {
    if (!metadata) return null;
    let jobId = typeof metadata.jobId === 'string' && metadata.jobId.trim() ? metadata.jobId.trim() : undefined;
    let taskIndex = typeof metadata.taskIndex === 'number' && Number.isInteger(metadata.taskIndex) && metadata.taskIndex >= 0 ? metadata.taskIndex : undefined;
    const threadId = typeof metadata.threadId === 'string' && metadata.threadId.trim() ? metadata.threadId.trim() : undefined;
    // Tabs opened before the explicit fields existed carry the task only in their contract id (`job#index`).
    if (!jobId && typeof metadata.contractId === 'string' && /^[^#]+#\d+$/.test(metadata.contractId)) {
      const [contractJob, contractIndex] = metadata.contractId.split('#');
      jobId = contractJob;
      taskIndex = Number(contractIndex);
    }
    if (jobId && taskIndex === undefined) jobId = undefined;
    if (!jobId && !threadId) return null;
    // Only tabs explicitly opened on a job task (jobId/taskIndex or a job#index contract) or a thread-only
    // view (readOnly) are agent-task tabs; a plain agent-owned chat (threadId + contract) is not.
    if (!jobId && metadata.readOnly !== true) return null;
    return { ...(jobId ? { jobId, taskIndex } : {}), ...(threadId ? { threadId } : {}) };
  }
}
