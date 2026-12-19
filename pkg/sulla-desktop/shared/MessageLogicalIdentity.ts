// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type LogicalIdentityCategory =
  | 'assistant_reply'
  | 'assistant_reply_superseded'
  | 'input'
  | 'decision_approval'
  | 'decision_question'
  | 'inline_file_reference'
  | 'pane_reference'
  | 'tool';

export interface LogicalMessageKey {
  readonly key:              string;
  readonly category:         LogicalIdentityCategory;
  readonly attempt:          number;
  readonly disposition:      number;
  /**
   * When true (entity cards like decisions, tools, file/pane references),
   * a live row matching a stored row under a different UI id MUST preserve
   * the stored id so Postgres ON CONFLICT (id) updates the existing row in place
   * instead of inserting a duplicate (e.g. legacy ws_tool_* vs decision-*).
   */
  readonly preserveStoredId: boolean;
}

export interface IdentifiableMessageLike {
  readonly id?:                  unknown;
  readonly kind?:                unknown;
  readonly role?:                unknown;
  readonly producer?:            unknown;
  readonly producerKind?:        unknown;
  readonly runId?:               unknown;
  readonly replyId?:             unknown;
  readonly streamId?:            unknown;
  readonly segment?:             unknown;
  readonly attempt?:             unknown;
  readonly disposition?:         unknown;
  readonly replyDisposition?:    unknown;
  readonly superseded?:          unknown;
  readonly metadata?:            unknown;
  readonly approvalId?:          unknown;
  readonly questionId?:          unknown;
  readonly decision?:            unknown;
  readonly status?:              unknown;
  readonly toolApproval?:        unknown;
  readonly toolQuestion?:        unknown;
  readonly threadId?:            unknown;
  readonly toolCallId?:          unknown;
  readonly fileId?:              unknown;
  readonly inlineFileReference?: unknown;
  readonly fileReferences?:      unknown;
  readonly toolPayloadRef?:      unknown;
  readonly toolCard?:            unknown;
  readonly meta?:                unknown;
}

/**
 * Single source of truth for logical identity across transcript message kinds.
 *
 * Pure TypeScript: no Vue, Electron, page, agent, or main-process imports.
 * Keeps superseded assistant reply audit rows distinct from active rows so
 * retries never collapse audit history.
 */
export class MessageLogicalIdentity {
  resolve(item: IdentifiableMessageLike | null | undefined): LogicalMessageKey | undefined {
    if (!item || typeof item !== 'object') return undefined;

    const assistantReply = this.resolveAssistantReply(item);
    if (assistantReply) return assistantReply;

    const userInput = this.resolveUserInput(item);
    if (userInput) return userInput;

    // Decision card kind checks use strict equality only (never as value literals).
    if (item.kind === 'tool_approval') return this.resolveApproval(item);
    if (item.kind === 'tool_question') return this.resolveQuestion(item);
    if (item.kind === 'inline_file_reference') return this.resolveInlineFileReference(item);
    if (item.kind === 'pane_reference') return this.resolvePaneReference(item);
    if (item.kind === 'tool') return this.resolveTool(item);

    return undefined;
  }

  keyOf(item: IdentifiableMessageLike | null | undefined): string | undefined {
    return this.resolve(item)?.key;
  }

  /**
   * Compare two items that share the same logical key.
   * Higher attempt wins; on a tie, higher disposition wins (final > interim/partial > none > superseded);
   * on a full tie, candidate (the later/live item) wins.
   */
  preferred<T extends IdentifiableMessageLike>(current: T, candidate: T): T {
    const currentKey = this.resolve(current);
    const candidateKey = this.resolve(candidate);
    if (!currentKey || !candidateKey) return candidate;
    if (candidateKey.attempt !== currentKey.attempt) {
      return candidateKey.attempt > currentKey.attempt ? candidate : current;
    }
    if (candidateKey.disposition !== currentKey.disposition) {
      return candidateKey.disposition > currentKey.disposition ? candidate : current;
    }
    return candidate;
  }

  /** Index the winning entry per logical key across a list of items. */
  latestByKey<T extends IdentifiableMessageLike>(items: readonly T[]): Map<string, T> {
    const latest = new Map<string, T>();
    for (const item of items) {
      const resolved = this.resolve(item);
      if (!resolved) continue;
      const previous = latest.get(resolved.key);
      if (!previous || this.preferred(previous, item) === item) {
        latest.set(resolved.key, item);
      }
    }
    return latest;
  }

  private resolveAssistantReply(item: IdentifiableMessageLike): LogicalMessageKey | undefined {
    const metadata = this.asRecord(item.metadata);
    const identity = this.asRecord(item.producer) ?? this.asRecord(metadata?.producer);
    const producerKind = identity?.producerKind ?? item.producerKind ?? metadata?.producerKind;
    const replyId = identity?.replyId ?? item.replyId ?? metadata?.replyId;
    const segment = identity?.segment ?? item.segment ?? metadata?.segment;

    if (
      producerKind !== 'assistant_reply'
      || typeof replyId !== 'string'
      || replyId.length === 0
      || typeof segment !== 'number'
      || !Number.isInteger(segment)
      || segment < 0
    ) {
      return undefined;
    }

    const attemptValue = identity?.attempt ?? item.attempt ?? metadata?.attempt;
    const attempt = typeof attemptValue === 'number' && Number.isFinite(attemptValue) ? attemptValue : 0;
    const dispositionValue = identity?.disposition ?? item.disposition ?? item.replyDisposition ?? metadata?.disposition ?? metadata?.replyDisposition;
    const disposition = dispositionValue === 'final' ? 2
      : dispositionValue === 'interim' || dispositionValue === 'partial' ? 1
        : dispositionValue === 'superseded' ? -1 : 0;

    if (item.superseded === true) {
      const runId = this.nonEmptyString(identity?.runId) ?? this.nonEmptyString(item.runId) ?? this.nonEmptyString(metadata?.runId) ?? '';
      const streamId = this.nonEmptyString(identity?.streamId) ?? this.nonEmptyString(item.streamId) ?? this.nonEmptyString(metadata?.streamId) ?? '';
      return {
        key: `assistant_reply_superseded:${ JSON.stringify([runId, replyId, attempt, streamId, segment]) }`,
        category: 'assistant_reply_superseded',
        attempt,
        disposition,
        preserveStoredId: false,
      };
    }

    return {
      key: `assistant_reply:${ JSON.stringify([replyId, segment]) }`,
      category: 'assistant_reply',
      attempt,
      disposition,
      preserveStoredId: false,
    };
  }

  private resolveUserInput(item: IdentifiableMessageLike): LogicalMessageKey | undefined {
    const metadata = this.asRecord(item.metadata);
    const inputProducerId = this.nonEmptyString(metadata?.inputProducerId);
    const isInput = item.kind === 'user' || item.role === 'user' || (item.kind === undefined && item.role === undefined);
    if (!isInput || !inputProducerId) return undefined;
    return {
      key: `input:${ JSON.stringify(inputProducerId) }`,
      category: 'input',
      attempt: 0,
      disposition: 0,
      preserveStoredId: false,
    };
  }

  private resolveApproval(item: IdentifiableMessageLike): LogicalMessageKey | undefined {
    const nested = this.asRecord(item.toolApproval);
    const approvalId = this.nonEmptyString(item.approvalId) ?? this.nonEmptyString(nested?.approvalId);
    if (!approvalId) return undefined;
    const decision = this.nonEmptyString(item.decision) ?? this.nonEmptyString(nested?.decision);
    const disposition = decision === 'approved' || decision === 'denied' || decision === 'timed_out' ? 1 : 0;
    return {
      key: `decision-approval:${ approvalId }`,
      category: 'decision_approval',
      attempt: 0,
      disposition,
      preserveStoredId: true,
    };
  }

  private resolveQuestion(item: IdentifiableMessageLike): LogicalMessageKey | undefined {
    const nested = this.asRecord(item.toolQuestion);
    const questionId = this.nonEmptyString(item.questionId) ?? this.nonEmptyString(nested?.questionId);
    if (!questionId) return undefined;
    const status = this.nonEmptyString(item.status) ?? this.nonEmptyString(nested?.status);
    const disposition = status === 'answered' || status === 'timed_out' ? 1 : 0;
    return {
      key: `decision-question:${ questionId }`,
      category: 'decision_question',
      attempt: 0,
      disposition,
      preserveStoredId: true,
    };
  }

  private resolveInlineFileReference(item: IdentifiableMessageLike): LogicalMessageKey | undefined {
    const inlineRef = this.asRecord(item.inlineFileReference);
    const firstFileRef = Array.isArray(item.fileReferences) ? this.asRecord(item.fileReferences[0]) : undefined;
    const nestedFileRef = this.asRecord(firstFileRef?.fileRef);

    const threadId = this.nonEmptyString(item.threadId) ?? this.nonEmptyString(inlineRef?.thread_id) ?? '';
    const toolCallId = this.nonEmptyString(item.toolCallId) ?? this.nonEmptyString(inlineRef?.tool_call_id) ?? '';
    const fileId = this.nonEmptyString(item.fileId)
      ?? this.nonEmptyString(inlineRef?.file_id)
      ?? this.nonEmptyString(firstFileRef?.fileId)
      ?? this.nonEmptyString(nestedFileRef?.fileId)
      ?? '';

    if (!fileId && !toolCallId) return undefined;
    if (!fileId && !threadId) return undefined;
    return {
      key: `inline_file_reference:${ JSON.stringify([threadId, toolCallId, fileId]) }`,
      category: 'inline_file_reference',
      attempt: 0,
      disposition: 0,
      preserveStoredId: true,
    };
  }

  private resolvePaneReference(item: IdentifiableMessageLike): LogicalMessageKey | undefined {
    const threadId = this.nonEmptyString(item.threadId);
    const toolCallId = this.nonEmptyString(item.toolCallId);
    if (!threadId || !toolCallId) return undefined;
    return {
      key: `pane_reference:${ JSON.stringify([threadId, toolCallId]) }`,
      category: 'pane_reference',
      attempt: 0,
      disposition: 0,
      preserveStoredId: true,
    };
  }

  private resolveTool(item: IdentifiableMessageLike): LogicalMessageKey | undefined {
    const payloadRef = this.asRecord(item.toolPayloadRef);
    const toolCard = this.asRecord(item.toolCard);
    const toolRunId = this.nonEmptyString(payloadRef?.toolRunId) ?? this.nonEmptyString(toolCard?.toolRunId);
    if (toolRunId) {
      return {
        key: `tool:run:${ JSON.stringify(toolRunId) }`,
        category: 'tool',
        attempt: 0,
        disposition: 0,
        preserveStoredId: true,
      };
    }

    const meta = this.asRecord(item.meta);
    const step = this.asRecord(meta?.step);
    const stepId = this.nonEmptyString(step?.stepId);
    if (stepId) {
      return {
        key: `tool:step:${ JSON.stringify(stepId) }`,
        category: 'tool',
        attempt: 0,
        disposition: 0,
        preserveStoredId: true,
      };
    }
    return undefined;
  }

  private asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  }

  private nonEmptyString(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }
}
