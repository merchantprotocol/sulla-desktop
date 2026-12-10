// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import type { ChatMessage } from '../languagemodels/BaseLanguageModel';

export interface TurnInputIdentity {
  messageId?: string;
  fingerprint: string;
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

  captureInput(messages: readonly ChatMessage[]): TurnInputIdentity {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message.role !== 'user' && message.role !== 'system') continue;

      const content = this.serializeContent(message.content);
      const fingerprint = createHash('sha256')
        .update(`${ message.role }\u0000${ content }\u0000${ index }`)
        .digest('hex');
      return {
        ...(typeof message.id === 'string' ? { messageId: message.id } : {}),
        fingerprint,
        role: message.role,
        messageIndex: index,
      };
    }

    return {
      fingerprint: createHash('sha256').update('none\u0000-1').digest('hex'),
      role: 'none',
      messageIndex: -1,
    };
  }

  record(
    metadata: Record<string, any>,
    input: TurnInputIdentity,
    messageCount: number,
    usableOutput: boolean,
    endedAtMs: number,
  ): void {
    const disposition: SilentTurnDispositionRecord = {
      ...input,
      messageCount,
      usableOutput,
      endedAtMs,
    };
    metadata[SilentTurnLedger.METADATA_KEY] = disposition;
  }

  alreadyAnswered(metadata: Record<string, any>, input: TurnInputIdentity, messageCount: number): boolean {
    const previous = metadata[SilentTurnLedger.METADATA_KEY] as SilentTurnDispositionRecord | undefined;
    return previous?.messageCount === messageCount && previous.fingerprint === input.fingerprint;
  }

  clear(metadata: Record<string, any>): void {
    delete metadata[SilentTurnLedger.METADATA_KEY];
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
