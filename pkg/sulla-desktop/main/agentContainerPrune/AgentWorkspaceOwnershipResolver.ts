// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AGENT_PERSISTENCE_KIND_LABEL } from './AgentContainerInventory';
import { PersistenceKeyHasher } from './AgentWorkspacePersistenceKeyHasher';

import type {
  AgentWorkspaceContainerReference,
  AgentWorkspaceGitState,
  AgentWorkspaceOwner,
  AgentWorkspaceTaskThreadRow,
} from './AgentContainerPruneTypes';
import type { AgentWorkspaceTaskThreadPort } from './repositories/AgentWorkspaceTaskThreadRepository';

/** Delegated identity taken from a container that this pass just pruned (its labels die with it). */
export interface AgentWorkspaceDelegatedEvidence {
  jobId: string;
  taskIndex?: number;
}

export interface AgentWorkspaceOwnershipInput {
  hashes: string[];
  references: AgentWorkspaceContainerReference[];
  gitStates: Map<string, AgentWorkspaceGitState | null>;
  delegatedEvidence: Map<string, AgentWorkspaceDelegatedEvidence>;
}

export interface AgentWorkspaceOwnership {
  owner: AgentWorkspaceOwner;
  referencedByContainer: boolean;
}

/**
 * Maps conversation-workspace hashes to owners. Containers in any state are evidence of use;
 * hidden delegated threads are matched by sha256(threadId)[:32]. Anything it cannot prove is
 * `unknown`, which the retention policy never removes.
 */
export class AgentWorkspaceOwnershipResolver {
  constructor(
    private readonly threads: AgentWorkspaceTaskThreadPort,
    private readonly hasher: PersistenceKeyHasher = new PersistenceKeyHasher(),
  ) {}

  async resolve(input: AgentWorkspaceOwnershipInput): Promise<Map<string, AgentWorkspaceOwnership>> {
    const referenced = new Set<string>();
    const conversations = new Set<string>();
    for (const reference of input.references) {
      const own = this.referenceHashes(reference);
      own.forEach(hash => referenced.add(hash));
      const threadId = reference.labels['com.sulla.thread-id'];
      if (threadId) referenced.add(this.hasher.hash(threadId));
      if (this.isConversationContainer(reference)) own.forEach(hash => conversations.add(hash));
    }

    const unresolved = input.hashes.filter(hash => !referenced.has(hash) && !conversations.has(hash));
    let threadIndex = new Map<string, AgentWorkspaceTaskThreadRow[]>();
    let lookupFailed = false;
    if (unresolved.length) {
      try {
        threadIndex = this.indexThreads(await this.threads.taskThreads());
      } catch {
        lookupFailed = true;
      }
    }

    const owners = new Map<string, AgentWorkspaceOwnership>();
    for (const hash of input.hashes) {
      owners.set(hash, {
        owner:                 this.ownerOf(hash, conversations, threadIndex, lookupFailed, input),
        referencedByContainer: referenced.has(hash),
      });
    }

    return owners;
  }

  private ownerOf(
    hash: string,
    conversations: Set<string>,
    threadIndex: Map<string, AgentWorkspaceTaskThreadRow[]>,
    lookupFailed: boolean,
    input: AgentWorkspaceOwnershipInput,
  ): AgentWorkspaceOwner {
    if (conversations.has(hash)) return { kind: 'conversation' };
    const rows = threadIndex.get(hash);
    if (rows?.length) {
      // A tab job's persistence key is a conversation key; never treat it as a hidden worker.
      if (rows.some(row => row.visibility === 'tab')) return { kind: 'conversation' };

      return {
        kind:  'delegated',
        tasks: rows.map(({ threadId: _threadId, ...task }) => task),
      };
    }
    if (lookupFailed) return { kind: 'lookup-failed' };

    const evidence = input.delegatedEvidence.get(hash);
    if (evidence && !evidence.jobId.startsWith('chat-')) {
      return { kind: 'delegated-missing-job', jobId: evidence.jobId, taskIndex: evidence.taskIndex };
    }
    const gitState = input.gitStates.get(hash);
    if (gitState) {
      if (gitState.jobId && !gitState.jobId.startsWith('chat-')) {
        return { kind: 'delegated-missing-job', jobId: gitState.jobId, ...(gitState.taskIndex !== null ? { taskIndex: gitState.taskIndex } : {}) };
      }

      return { kind: 'conversation' };
    }

    return { kind: 'unknown' };
  }

  private referenceHashes(reference: AgentWorkspaceContainerReference): string[] {
    const hashes = new Set<string>();
    if (this.hasher.isHash(reference.persistenceHash)) hashes.add(reference.persistenceHash);
    for (const source of reference.mountSources) {
      const hash = this.hasher.hashFromMountSource(source);
      if (hash) hashes.add(hash);
    }

    return [...hashes];
  }

  private isConversationContainer(reference: AgentWorkspaceContainerReference): boolean {
    return reference.labels[AGENT_PERSISTENCE_KIND_LABEL] === 'conversation' ||
      reference.labels['com.sulla.launch-kind'] === 'chat' ||
      (reference.labels['com.sulla.job-id'] ?? '').startsWith('chat-');
  }

  private indexThreads(rows: AgentWorkspaceTaskThreadRow[]): Map<string, AgentWorkspaceTaskThreadRow[]> {
    const index = new Map<string, AgentWorkspaceTaskThreadRow[]>();
    for (const row of rows) {
      const hash = this.hasher.hash(row.threadId);
      const bucket = index.get(hash);
      if (bucket) bucket.push(row);
      else index.set(hash, [row]);
    }

    return index;
  }
}
