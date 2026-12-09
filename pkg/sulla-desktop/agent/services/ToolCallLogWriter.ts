// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';
import type { ConversationEvent } from './SullaLogger';

export class ToolCallLogWriter {
  private readonly fileAssociations = new Map<string, string | null>();
  private readonly associationLookups = new Map<string, Promise<string | null>>();
  private readonly maxAssociations = 2000;

  constructor(
    private readonly append: (conversationId: string, event: ConversationEvent) => boolean,
    private readonly resolveJsonlPath: (conversationId: string) => string,
    private readonly redactArgs: (toolName: string, args: unknown) => unknown,
    private readonly lookupFileAssociation: (conversationId: string) => Promise<{ log_file: string | null }>,
  ) {}

  associate(conversationId: string, logFile: string): void {
    this.cacheAssociation(conversationId, logFile);
  }

  disassociate(conversationId: string): void {
    this.fileAssociations.delete(conversationId);
    this.associationLookups.delete(conversationId);
  }

  /**
   * The JSONL append is the durable outbox. Associations are normally primed by
   * start(); resumed threads resolve the old history mapping once on cache miss.
   */
  async write(conversationId: string, toolName: string, args: unknown, result?: unknown, toolCallId?: string): Promise<boolean> {
    const written = this.append(conversationId, {
      ts: new Date().toISOString(), type: 'tool_call', toolName,
      args: this.redactArgs(toolName, args),
      ...(result !== undefined ? { result } : {}), ...(toolCallId ? { toolCallId } : {}),
    });
    if (!written) return false;

    const file = await this.getFileAssociation(conversationId);
    return Boolean(file && path.resolve(file) === path.resolve(this.resolveJsonlPath(conversationId)));
  }

  private async getFileAssociation(conversationId: string): Promise<string | null> {
    if (this.fileAssociations.has(conversationId)) {
      const cached = this.fileAssociations.get(conversationId) ?? null;
      this.cacheAssociation(conversationId, cached);
      return cached;
    }

    let lookup = this.associationLookups.get(conversationId);
    if (!lookup) {
      lookup = this.lookupFileAssociation(conversationId)
        .then(association => association.log_file)
        .catch(() => null);
      this.associationLookups.set(conversationId, lookup);
    }
    const logFile = await lookup;
    if (this.associationLookups.get(conversationId) === lookup) {
      this.associationLookups.delete(conversationId);
      if (!this.fileAssociations.has(conversationId)) this.cacheAssociation(conversationId, logFile);
    }
    return this.fileAssociations.get(conversationId) ?? logFile;
  }

  private cacheAssociation(conversationId: string, logFile: string | null): void {
    this.fileAssociations.delete(conversationId);
    if (this.fileAssociations.size >= this.maxAssociations) {
      const oldest = this.fileAssociations.keys().next().value;
      if (oldest) this.fileAssociations.delete(oldest);
    }
    this.fileAssociations.set(conversationId, logFile);
  }
}
