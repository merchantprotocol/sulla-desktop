// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Exact owner identity emitted by the authenticated delegated-task runtime. */
export class AuthenticatedParentTaskIdentity {
  constructor(readonly jobId: string, readonly taskIndex: number, readonly threadId: string) {
    if (!jobId.trim() || !Number.isSafeInteger(taskIndex) || taskIndex < 0 || !threadId.trim()) {
      throw new Error('Authenticated parent task identity is incomplete.');
    }
  }
}

/** Reads only the runtime-owned delegated markers; labels, channels and thread lookup are not identity. */
export class SpawnParentIdentityResolver {
  resolve(metadata: unknown): AuthenticatedParentTaskIdentity | undefined {
    if (!metadata || typeof metadata !== 'object') return undefined;
    const state = metadata as Record<string, unknown>;
    const rawJobId = state.delegatedJobId;
    const rawTaskIndex = state.delegatedTaskIndex;
    const hasJobId = rawJobId !== undefined && rawJobId !== null && rawJobId !== '';
    const hasTaskIndex = rawTaskIndex !== undefined && rawTaskIndex !== null;
    const requiresParent = Number(state.subAgentDepth ?? 0) > 0;

    if (!hasJobId && !hasTaskIndex) {
      if (requiresParent) throw new Error('Delegated task is missing its authenticated parent job/task identity.');
      return undefined;
    }
    if (!hasJobId || !hasTaskIndex || typeof rawJobId !== 'string' || !Number.isSafeInteger(rawTaskIndex) || Number(rawTaskIndex) < 0) {
      throw new Error('Delegated task has an incomplete authenticated parent job/task identity.');
    }
    if (typeof state.threadId !== 'string' || !state.threadId.trim()) {
      throw new Error('Delegated task is missing the thread for its authenticated parent identity.');
    }
    return new AuthenticatedParentTaskIdentity(rawJobId.trim(), Number(rawTaskIndex), state.threadId);
  }
}
