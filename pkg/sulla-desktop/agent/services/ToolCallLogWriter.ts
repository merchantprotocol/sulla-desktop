// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';
import type { ConversationEvent } from './SullaLogger';

export class ToolCallLogWriter {
  private readonly fileAssociations = new Map<string, string>();
  private readonly maxAssociations = 2000;

  constructor(
    private readonly append: (conversationId: string, event: ConversationEvent) => boolean,
    private readonly resolveJsonlPath: (conversationId: string) => string,
    private readonly redactArgs: (toolName: string, args: unknown) => unknown,
  ) {}

  associate(conversationId: string, logFile: string): void {
    if (this.fileAssociations.size >= this.maxAssociations && !this.fileAssociations.has(conversationId)) {
      const oldest = this.fileAssociations.keys().next().value;
      if (oldest) this.fileAssociations.delete(oldest);
    }
    this.fileAssociations.set(conversationId, logFile);
  }

  disassociate(conversationId: string): void {
    this.fileAssociations.delete(conversationId);
  }

  /**
   * The JSONL append is the durable outbox; association is populated by start()
   * so the tool executor never waits for a Postgres read on this path.
   */
  async write(conversationId: string, toolName: string, args: unknown, result?: unknown, toolCallId?: string): Promise<boolean> {
    const written = this.append(conversationId, {
      ts: new Date().toISOString(), type: 'tool_call', toolName,
      args: this.redactArgs(toolName, args),
      ...(result !== undefined ? { result } : {}), ...(toolCallId ? { toolCallId } : {}),
    });
    if (!written) return false;

    const file = this.fileAssociations.get(conversationId);
    return Boolean(file && path.resolve(file) === path.resolve(this.resolveJsonlPath(conversationId)));
  }
}
