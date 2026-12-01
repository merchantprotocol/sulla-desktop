// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { computed, shallowRef, watch, type ComputedRef, type ShallowRef } from 'vue';

import { AgentTaskFinishNote } from './AgentTaskFinishNote';
import type { AgentTaskTabStatus } from '@pkg/shared/agentState/AgentStateSnapshot';

import type { AgentTaskIdentity, AgentTaskTranscriptTask } from './AgentTaskTranscriptTypes';

/** The subset of a tab's `agentChat` metadata this tab reads. Unknown fields are ignored. */
export interface AgentTaskTabMetadata {
  jobId?:      unknown;
  taskIndex?:  unknown;
  threadId?:   unknown;
  contractId?: unknown;
  readOnly?:   unknown;
  finishNote?: unknown;
  /** Durable task status and finish time the opener recorded (#3183); written back when the run ends. */
  status?:     unknown;
  finishedAt?: unknown;
}

/** The tab metadata fields to write back once the run has finished (the tab's own record catches up). */
export interface AgentTaskTabSettledPatch {
  status?:    AgentTaskTabStatus;
  finishedAt: string | null;
  readOnly:   true;
  finishNote: string;
}

/**
 * Reads a tab's metadata reactively. `undefined` means "not known yet" (the tab fails
 * closed: no send leaves it); `null` means the tab carries no agent metadata.
 */
export type AgentTaskTabLookup = (tabId: string) => AgentTaskTabMetadata | null | undefined;

/**
 * Which sub-agent task a chat tab shows, read from the tab's own metadata, and whether it
 * can still be steered. The task header from the agent log (`task`) is the live truth:
 * once it reports the run finished, the tab turns read-only and says how and when.
 * A tab with only a thread id (its job record expired) is always read-only.
 */
export class AgentTaskTabContext {
  /**
   * Latest task header (from the agent log, or the live agent-state snapshot); set through
   * `publish` while the tab follows the run. A finished header is final.
   */
  readonly task: ShallowRef<AgentTaskTranscriptTask | null> = shallowRef(null);
  /** True while this tab's metadata is still unknown; every send is refused until it resolves. */
  readonly pending: ComputedRef<boolean>;
  readonly identity: ComputedRef<AgentTaskIdentity | null>;
  readonly readOnly: ComputedRef<boolean>;
  readonly finishNote: ComputedRef<string | null>;
  /** Set once the run has finished and the tab's own metadata does not say so yet. */
  readonly settled: ComputedRef<AgentTaskTabSettledPatch | null>;
  /** Resolves once the metadata is known (immediately for metadata passed in synchronously). */
  readonly ready: Promise<void>;

  constructor(tabId: string | undefined, lookup: AgentTaskTabLookup, private readonly note = new AgentTaskFinishNote()) {
    const metadata = computed(() => tabId ? lookup(tabId) : null);
    this.pending = computed(() => metadata.value === undefined);
    this.identity = computed(() => AgentTaskTabContext.parse(metadata.value));
    this.readOnly = computed(() => {
      const identity = this.identity.value;
      if (!identity) return false;
      const task = this.task.value;
      return metadata.value?.readOnly === true || !this.canSteer(identity) || (!!task && !task.live);
    });
    this.finishNote = computed(() => {
      if (!this.identity.value) return null;
      const task = this.task.value;
      if (task && !task.live) return this.note.format(task);
      const fromTab = metadata.value?.finishNote;
      if (typeof fromTab === 'string' && fromTab.trim()) return fromTab.trim();
      // The opener marked the task finished without a time; still say how it ended.
      const status = metadata.value?.status;
      return metadata.value?.readOnly === true && typeof status === 'string' && !AgentTaskTabContext.liveStatuses.has(status)
        ? this.note.format({ status: status as AgentTaskTranscriptTask['status'], finishedAt: typeof metadata.value?.finishedAt === 'string' ? metadata.value.finishedAt : null })
        : null;
    });
    this.settled = computed<AgentTaskTabSettledPatch | null>(() => {
      const task = this.task.value;
      const finishNote = this.finishNote.value;
      if (!this.identity.value || !task || task.live || !finishNote) return null;
      const status = task.status === 'unknown' ? undefined : task.status;
      const current = metadata.value;
      if (current?.readOnly === true && current.finishNote === finishNote && (!status || current.status === status)) return null;
      return { ...(status ? { status } : {}), finishedAt: task.finishedAt, readOnly: true, finishNote };
    });
    this.ready = this.whenResolved();
  }

  /**
   * Records the newest task header. A finished task stays finished: a later "live" header
   * (a log tail or snapshot that has not caught up yet) never reopens the composer.
   */
  publish(task: AgentTaskTranscriptTask): void {
    const current = this.task.value;
    if (current && !current.live && task.live) return;
    this.task.value = task;
  }

  /** Task statuses that still accept steering. */
  static readonly liveStatuses: ReadonlySet<string> = new Set(['queued', 'running', 'parked', 'blocked']);

  /** True only for a tab opened on a sub-agent task (agentChat with a job task or an expired job's thread). */
  get active(): boolean { return this.identity.value !== null }

  /** True when no send from this tab may take the normal chat path: a sub-agent task, or not known yet. */
  get ownsSends(): boolean { return this.pending.value || this.active }

  /** Steering needs the job task; a thread-only tab cannot reach the run. */
  canSteer(identity = this.identity.value): identity is AgentTaskIdentity & { jobId: string; taskIndex: number } {
    return !!identity?.jobId && Number.isInteger(identity.taskIndex) && (identity.taskIndex as number) >= 0;
  }

  /** Contract id of a tab opened on an archived task whose job record is gone: `thread:<threadId>`. */
  static readonly threadContractPrefix = 'thread:';

  /**
   * One tab's metadata from what its host passes in: the `agentChat` binding (job task, read-only,
   * finish note) completed by the tab's contract and thread ids. `undefined` stays "not known yet".
   */
  static fromTab(agentChat: AgentTaskTabMetadata | null | undefined, contractId?: string, threadId?: string): AgentTaskTabMetadata | null | undefined {
    if (agentChat === undefined) return undefined;
    const merged: AgentTaskTabMetadata = { ...(contractId ? { contractId } : {}), ...(threadId ? { threadId } : {}) };
    for (const [field, value] of Object.entries(agentChat ?? {})) {
      if (value !== undefined) (merged as Record<string, unknown>)[field] = value;
    }
    return Object.keys(merged).length ? merged : null;
  }

  static parse(metadata: AgentTaskTabMetadata | null | undefined): AgentTaskIdentity | null {
    if (!metadata) return null;
    let jobId = typeof metadata.jobId === 'string' && metadata.jobId.trim() ? metadata.jobId.trim() : undefined;
    let taskIndex = typeof metadata.taskIndex === 'number' && Number.isInteger(metadata.taskIndex) && metadata.taskIndex >= 0 ? metadata.taskIndex : undefined;
    const contract = typeof metadata.contractId === 'string' ? metadata.contractId.trim() : '';
    const archived = contract.startsWith(AgentTaskTabContext.threadContractPrefix) && contract.length > AgentTaskTabContext.threadContractPrefix.length;
    const threadId = typeof metadata.threadId === 'string' && metadata.threadId.trim()
      ? metadata.threadId.trim()
      : archived ? contract.slice(AgentTaskTabContext.threadContractPrefix.length) : undefined;
    // Tabs opened before the explicit fields existed carry the task only in their contract id (`job#index`).
    if (!jobId && typeof metadata.contractId === 'string' && /^[^#]+#\d+$/.test(metadata.contractId)) {
      const [contractJob, contractIndex] = metadata.contractId.split('#');
      jobId = contractJob;
      taskIndex = Number(contractIndex);
    }
    if (jobId && taskIndex === undefined) jobId = undefined;
    if (!jobId && !threadId) return null;
    // Only tabs explicitly opened on a job task (jobId/taskIndex or a job#index contract) or a thread-only
    // view (an archived `thread:` contract, or read-only) are agent-task tabs; a lead agent's chat is not.
    if (!jobId && !archived && metadata.readOnly !== true) return null;
    return { ...(jobId ? { jobId, taskIndex } : {}), ...(threadId ? { threadId } : {}) };
  }

  private whenResolved(): Promise<void> {
    if (!this.pending.value) return Promise.resolve();
    return new Promise(resolve => {
      const stop = watch(this.pending, pending => {
        if (pending) return;
        stop();
        resolve();
      });
    });
  }
}
