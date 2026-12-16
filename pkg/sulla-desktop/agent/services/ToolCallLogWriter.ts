// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ConversationEvent } from './SullaLogger';

/**
 * Builds the `tool_call` transcript event (redacted arguments, full result)
 * and hands it to the logger. The result is stored in full in Postgres, so
 * the tool-payload viewer can load it by toolCallId.
 */
export class ToolCallLogWriter {
  constructor(
    private readonly append: (conversationId: string, event: ConversationEvent) => boolean,
    private readonly redactArgs: (toolName: string, args: unknown) => unknown,
  ) {}

  /** True once the Postgres transcript writer queued the event; false when it was excluded as wallet data or refused. */
  write(conversationId: string, toolName: string, args: unknown, result?: unknown, toolCallId?: string): boolean {
    return this.append(conversationId, {
      ts: new Date().toISOString(), type: 'tool_call', toolName,
      args: this.redactArgs(toolName, args),
      ...(result !== undefined ? { result } : {}), ...(toolCallId ? { toolCallId } : {}),
    });
  }
}
