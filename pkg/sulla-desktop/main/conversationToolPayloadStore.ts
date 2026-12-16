// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Where a completed tool event is looked up: the stored conversation history in Postgres. */
export interface ConversationToolEventSource {
  findToolCallResult(threadId: string, toolCallId: string): Promise<Record<string, unknown> | null>;
}

/**
 * Resolves one complete tool event (a `tool_call` carrying its `result`) from
 * the stored conversation in Postgres — never from the ~/sulla/logs files, so
 * it works with training logs off and after those files are deleted.
 */
export class ConversationToolPayloadStore {
  constructor(private readonly history: ConversationToolEventSource) {}

  async load(threadId: string, toolRunId: string): Promise<unknown | null> {
    if (!threadId || !toolRunId || toolRunId.length > 500 || /[\r\n]/.test(toolRunId)) return null;
    const event = await this.history.findToolCallResult(threadId, toolRunId);
    if (event?.type !== 'tool_call' || event.toolCallId !== toolRunId || !Object.prototype.hasOwnProperty.call(event, 'result')) return null;
    return event;
  }
}
