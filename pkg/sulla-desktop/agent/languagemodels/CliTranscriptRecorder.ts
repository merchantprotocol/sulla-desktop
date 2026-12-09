// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ConversationEvent } from '../services/SullaLogger';
import Logging from '@pkg/utils/logging';

export type CliTranscriptProvider = 'claude-code' | 'codex';
export type CliTranscriptDirection = 'prompt' | 'stdout' | 'stderr' | 'exit';

export interface CliTranscriptRunContext {
  provider: CliTranscriptProvider;
  model: string;
  cliSessionId?: string;
  jobId?: string;
  taskIndex?: number;
  agentId?: string;
}

export interface CliTranscriptLogger {
  log(conversationId: string, event: ConversationEvent): unknown;
}

/** Records lossless CLI turn snapshots using the logger's existing synchronous JSONL append. */
export class CliTranscriptRecorder {
  private sequence = 0;
  private cliSessionId?: string;

  constructor(
    private readonly logger: CliTranscriptLogger,
    private readonly conversationId: string,
    private readonly context: CliTranscriptRunContext,
    private readonly onWriteFailure: (error: unknown) => void = error => {
      Logging.background.error(`[CliTranscriptRecorder] Failed to write ${ context.provider } transcript event`, error);
    },
  ) {
    this.cliSessionId = context.cliSessionId;
  }

  setSessionId(sessionId: string | undefined): void {
    if (sessionId) this.cliSessionId = sessionId;
  }

  recordPrompt(stdin: string, prompt: string, systemPrompt?: string): void {
    this.record('prompt', {
      type: 'prompt',
      stdin,
      prompt,
      ...(systemPrompt === undefined ? {} : { system_prompt: systemPrompt }),
    });
  }

  recordStdout(event: unknown): void {
    if (this.isStreamingDelta(event)) return;
    this.record('stdout', event);
  }

  recordStderr(text: string): void {
    this.record('stderr', { text });
  }

  recordExit(event: unknown): void {
    this.record('exit', event);
  }

  private record(direction: CliTranscriptDirection, event: unknown): void {
    const entry: ConversationEvent = {
      ts: new Date().toISOString(),
      type: 'cli_event',
      provider: this.context.provider,
      direction,
      model: this.context.model,
      cli_session_id: this.cliSessionId ?? null,
      job_id: this.context.jobId ?? null,
      task_index: this.context.taskIndex ?? null,
      agent_id: this.context.agentId ?? null,
      seq: ++this.sequence,
      event,
    };

    // SullaLogger.log still appends synchronously; this only defers the append
    // until the current callback stack returns and does not hide disk latency.
    queueMicrotask(() => {
      try {
        const result = this.logger.log(this.conversationId, entry);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          Promise.resolve(result).catch(error => this.reportWriteFailure(error));
        }
      } catch (error) {
        this.reportWriteFailure(error);
      }
    });
  }

  private reportWriteFailure(error: unknown): void {
    try { this.onWriteFailure(error) } catch { /* transcript failures must never affect the CLI provider */ }
  }

  private isStreamingDelta(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const event = value as Record<string, any>;
    const type = typeof event.type === 'string' ? event.type : '';
    const nestedType = typeof event.event?.type === 'string' ? event.event.type : '';
    const legacyType = typeof event.msg?.type === 'string' ? event.msg.type : '';

    // Complete assistant/user messages and Codex item.completed events carry
    // the full text, reasoning, arguments and results. Keep those snapshots;
    // omit only their high-volume token-delta transport events.
    return type === 'content_block_delta'
      || nestedType === 'content_block_delta'
      || type === 'item.delta'
      || type === 'item_delta'
      || type === 'agent_message_delta'
      || legacyType === 'agent_message_delta';
  }
}
