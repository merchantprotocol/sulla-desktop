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

  captureInput(messages: readonly ChatMessage[]): TurnInputIdentity {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.role !== 'user' && message.role !== 'system') continue;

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
        messageIndex: index,
      };
    }

    return {
      stableInputIds: [],
      fingerprint: createHash('sha256').update('none\u0000-1').digest('hex'),
      hasFingerprint: true,
      role: 'none',
      messageIndex: -1,
    };
  }

  combineInputs(primary: TurnInputIdentity, additional: readonly TurnInputIdentity[]): TurnInputIdentity {
    if (!additional.length) return primary;
    const inputs = [primary, ...additional];
    const stableInputIds = [...new Set(inputs.flatMap(input => input.stableInputIds))].sort();
    const fallbackFingerprints = inputs.filter(input => input.hasFingerprint).map(input => input.fingerprint);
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
    const delivered = new Set(
      Array.isArray(metadata[SilentTurnLedger.DELIVERED_INPUT_IDS_KEY])
        ? metadata[SilentTurnLedger.DELIVERED_INPUT_IDS_KEY] as string[]
        : [],
    );
    const allStableIdsDelivered = input.stableInputIds.every(id => delivered.has(id));
    // Anonymous fingerprints match only the same transcript snapshot; pure
    // stable-ID matches stay independent of message count.
    const fallbackDelivered = !input.hasFingerprint || (
      previous?.fingerprint === input.fingerprint
      && previous?.messageCount === messageCount
    );
    return allStableIdsDelivered && fallbackDelivered;
  }

  identityKey(input: TurnInputIdentity): string {
    return `${ input.stableInputIds.length ? `ids:${ JSON.stringify(input.stableInputIds) }` : '' }${ input.hasFingerprint ? `|fingerprint:${ input.fingerprint }` : '' }`;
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
    const add = (value: unknown) => {
      if (typeof value !== 'string') return;
      const id = value.trim();
      if (id) ids.add(id.slice(0, 300));
    };
    const addMany = (values: unknown) => {
      if (Array.isArray(values)) for (const id of values) add(id);
    };

    add(metadata.inputId);
    addMany(metadata.inputIds);
    for (const wait of Array.isArray(metadata.parentInputWait) ? metadata.parentInputWait : []) {
      if (wait && typeof wait === 'object') add(wait.inputId);
    }
    add(metadata.jobMessageId);
    addMany(metadata.jobMessageIds);
    add(metadata.inboxMessageId);
    addMany(metadata.inboxMessageIds);

    for (const entry of Array.isArray(metadata.completionEntries) ? metadata.completionEntries : []) {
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

  private serializeContent(content: ChatMessage['content']): string {
    if (typeof content === 'string') return content;
    try {
      return JSON.stringify(content) ?? '';
    } catch {
      return String(content);
    }
  }
}
