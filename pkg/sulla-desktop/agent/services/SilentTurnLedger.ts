// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import type { ChatMessage } from '../languagemodels/BaseLanguageModel';
import { CompletionKey } from '../app/Services/CompletionKey';

export interface TurnInputIdentity {
  messageId?: string;
  stableInputIds: string[];
  fingerprint: string;
  hasFingerprint: boolean;
  role: 'user' | 'system' | 'none';
  messageIndex: number;
  messageKeys?: string[];
  source?: string;
}

export interface SilentTurnDispositionRecord extends TurnInputIdentity {
  messageCount: number;
  usableOutput: boolean;
  endedAtMs: number;
}

/** Persists the exact latest input a completed graph run answered. */
export class SilentTurnLedger {
  static readonly METADATA_KEY = 'silentTurnDisposition';
  static readonly DELIVERED_INPUT_IDS_KEY = 'silentTurnDeliveredInputIds';
  static readonly MAX_DELIVERED_INPUT_IDS = 200;

  captureInput(messages: readonly ChatMessage[], messageIndexOffset = 0): TurnInputIdentity {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.role !== 'user' && message.role !== 'system') continue;
      const messageIndex = messageIndexOffset + index;

      const content = this.serializeContent(message.content);
      const fingerprint = createHash('sha256')
        .update(`${ message.role }\u0000${ content }`)
        .digest('hex');
      const stableInputIds = this.stableInputIds(message.metadata);
      return {
        ...(typeof message.id === 'string' ? { messageId: message.id } : {}),
        stableInputIds,
        fingerprint,
        hasFingerprint: stableInputIds.length === 0,
        role: message.role,
        messageIndex,
        messageKeys: [typeof message.id === 'string' ? `id:${ message.id }` : `index:${ messageIndex }`],
        ...(typeof message.metadata?.source === 'string' ? { source: message.metadata.source } : {}),
      };
    }

    return {
      stableInputIds: [],
      fingerprint: createHash('sha256').update('none\u0000-1').digest('hex'),
      hasFingerprint: true,
      role: 'none',
      messageIndex: messageIndexOffset - 1,
      messageKeys: [],
    };
  }

  combineInputs(primary: TurnInputIdentity, additional: readonly TurnInputIdentity[]): TurnInputIdentity {
    if (!additional.length) return primary;
    const inputs = [primary, ...additional];
    const stableInputIds = [...new Set(inputs.flatMap(input => input.stableInputIds))].sort();
    const fallbackFingerprints = inputs.filter(input => input.hasFingerprint).map(input => input.fingerprint);
    const messageKeys = [...new Set(inputs.flatMap(input => input.messageKeys ?? []))];
    const fingerprint = fallbackFingerprints.length > 1
      ? createHash('sha256').update(JSON.stringify(fallbackFingerprints)).digest('hex')
      : fallbackFingerprints[0] ?? primary.fingerprint;
    return {
      ...(primary.messageId ? { messageId: primary.messageId } : {}),
      stableInputIds,
      fingerprint,
      hasFingerprint: fallbackFingerprints.length > 0,
      role: primary.role,
      messageIndex: primary.messageIndex,
      messageKeys: messageKeys.length > 1
        ? [`group:${ createHash('sha256').update(JSON.stringify(messageKeys)).digest('hex') }`]
        : messageKeys,
      ...(primary.source ? { source: primary.source } : {}),
    };
  }

  record(
    metadata: Record<string, any>,
    input: TurnInputIdentity,
    messageCount: number,
    usableOutput: boolean,
    endedAtMs: number,
  ): void {
    if (!input.stableInputIds.length || input.hasFingerprint) {
      const disposition: SilentTurnDispositionRecord = {
        ...input,
        stableInputIds: [],
        messageCount,
        usableOutput,
        endedAtMs,
      };
      metadata[SilentTurnLedger.METADATA_KEY] = disposition;
    } else {
      // Stable identities live only in the bounded set below, not a second
      // unbounded copy in the latest-disposition record.
      delete metadata[SilentTurnLedger.METADATA_KEY];
    }

    if (!input.stableInputIds.length) return;
    const current = Array.isArray(metadata[SilentTurnLedger.DELIVERED_INPUT_IDS_KEY])
      ? metadata[SilentTurnLedger.DELIVERED_INPUT_IDS_KEY] as string[]
      : [];
    metadata[SilentTurnLedger.DELIVERED_INPUT_IDS_KEY] = [...new Set([...current, ...input.stableInputIds])]
      .slice(-SilentTurnLedger.MAX_DELIVERED_INPUT_IDS);
  }

  alreadyAnswered(metadata: Record<string, any>, input: TurnInputIdentity, messageCount: number): boolean {
    const previous = metadata[SilentTurnLedger.METADATA_KEY] as SilentTurnDispositionRecord | undefined;
    const delivered = this.deliveredIds(metadata);
    const allStableIdsDelivered = input.stableInputIds.every(id => delivered.has(id));
    // Anonymous fingerprints match only the same transcript snapshot; pure
    // stable-ID matches stay independent of message count.
    const previousMessageKeys = Array.isArray(previous?.messageKeys) ? previous.messageKeys : undefined;
    const sameMessageKeys = previousMessageKeys
      ? JSON.stringify(previousMessageKeys) === JSON.stringify(input.messageKeys ?? [])
      : previous?.messageId === input.messageId && previous?.messageIndex === input.messageIndex;
    const fallbackDelivered = !input.hasFingerprint || (
      previous?.fingerprint === input.fingerprint
      && previous?.messageCount === messageCount
      && sameMessageKeys
    );
    return allStableIdsDelivered && fallbackDelivered;
  }

  alreadyDelivered(metadata: Record<string, any>, input: TurnInputIdentity): boolean {
    if (!input.stableInputIds.length) return false;
    const delivered = this.deliveredIds(metadata);
    return input.stableInputIds.every(id => delivered.has(id));
  }

  identityKey(input: TurnInputIdentity): string {
    const messageIdentity = input.messageKeys?.length
      ? `messages:${ JSON.stringify(input.messageKeys) }`
      : input.messageId ? `id:${ input.messageId }` : `index:${ input.messageIndex }`;
    return `${ messageIdentity }${ input.source ? `|source:${ input.source }` : '' }${ input.stableInputIds.length ? `|ids:${ JSON.stringify(input.stableInputIds) }` : '' }${ input.hasFingerprint ? `|fingerprint:${ input.fingerprint }` : '' }`;
  }

  clear(metadata: Record<string, any>): void {
    // A new human turn resets the empty-run fingerprint, but already delivered
    // event ids remain durable so stale inbox/wait replays are still consumed.
    delete metadata[SilentTurnLedger.METADATA_KEY];
  }

  private stableInputIds(value: ChatMessage['metadata']): string[] {
    const metadata = value as Record<string, any> | undefined;
    if (!metadata) return [];
    const ids = new Set<string>();
    const completionIds = new Set<string>();
    const completionEntries = Array.isArray(metadata.completionEntries) ? metadata.completionEntries : [];
    for (const entry of completionEntries) {
      if (!entry || typeof entry !== 'object' || !CompletionKey.isTaskCompletion(entry)) continue;
      try {
        completionIds.add(CompletionKey.of(entry));
        completionIds.add(CompletionKey.inputProducerId(entry));
      } catch { /* Ignore malformed advisory metadata. */ }
    }
    const add = (value: unknown) => {
      if (typeof value !== 'string') return;
      const id = value.trim();
      if (id && !completionIds.has(id)) ids.add(id.slice(0, 300));
    };
    const addMany = (values: unknown) => {
      if (Array.isArray(values)) for (const id of values) add(id);
    };

    add(metadata.inputId);
    addMany(metadata.inputIds);
    for (const wait of Array.isArray(metadata.parentInputWait) ? metadata.parentInputWait : []) {
      if (wait && typeof wait === 'object' && wait.kind !== 'completion') add(wait.inputId);
    }
    add(metadata.jobMessageId);
    addMany(metadata.jobMessageIds);
    add(metadata.inboxMessageId);
    addMany(metadata.inboxMessageIds);

    for (const entry of completionEntries) {
      if (!entry || typeof entry !== 'object') continue;
      try { add(CompletionKey.of(entry)); } catch { /* Ignore malformed advisory metadata. */ }
    }

    const remoteA2a = metadata.remoteA2a?.ids?.messageId ?? metadata.remoteA2a?.messageId;
    add(remoteA2a);
    if (typeof metadata.remoteA2a?.cloudMessageId === 'string') add(`cloud-a2a:${ metadata.remoteA2a.cloudMessageId }`);
    add(metadata.inputProducerId);
    addMany(metadata.humanSendIds);
    add(metadata.humanSendId);

    // agent_wait_timer wakes carry a unique wait id from the durable wait row;
    // including both names keeps compatibility with callers during rollout.
    add(metadata.waitId);
    add(metadata.agentWaitId);
    add(metadata.wakeId);
    if (metadata.source === 'agent_wait_timer'
        && typeof metadata.jobId === 'string'
        && Number.isInteger(metadata.taskIndex)) {
      const wakeAt = metadata.waitAt ?? metadata.wakeAt;
      if (typeof wakeAt === 'number' || typeof wakeAt === 'string') {
        add(`${ metadata.jobId }:${ metadata.taskIndex }:${ wakeAt }`);
      }
    }

    return [...ids].sort();
  }

  private deliveredIds(metadata: Record<string, any>): Set<string> {
    return new Set(
      Array.isArray(metadata[SilentTurnLedger.DELIVERED_INPUT_IDS_KEY])
        ? metadata[SilentTurnLedger.DELIVERED_INPUT_IDS_KEY] as string[]
        : [],
    );
  }

  private serializeContent(content: ChatMessage['content']): string {
    if (typeof content === 'string') return content;
    try {
      return JSON.stringify(content) ?? '';
    } catch {
      return String(content);
    }
  }
}
