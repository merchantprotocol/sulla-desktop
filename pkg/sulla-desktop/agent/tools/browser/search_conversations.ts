// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import readline from 'node:readline';

import { BaseTool, ToolResponse } from '../base';

import { LogSecretScrubber } from '@pkg/agent/services/LogSecretScrubber';

import { ConversationThreadStore } from '@pkg/agent/database/models/ConversationThreadStore';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { postgresClient } from '@pkg/agent/database/PostgresClient';

/** Max messages returned by the `messages` action before tail-trimming. */
const MESSAGES_DEFAULT_LIMIT = 40;
/** Per-message character cap so one long turn can't swamp the transcript. */
const PER_MESSAGE_CHAR_CAP = 600;
/** Overall transcript character budget (keeps the recall payload compact). */
const TRANSCRIPT_CHAR_BUDGET = 8000;
/** Keep each tool input/result compact in the agent-to-agent transcript. */
const TOOL_STEP_SUMMARY_CHAR_CAP = 250;

/**
 * Render a single stored message's content (string OR content-block array) to
 * plain text. Tool-use / tool-result / image blocks are collapsed to short
 * placeholders — the recall agent wants the dialogue, not tool plumbing.
 */
function renderMessageText(content: any, secrets: LogSecretScrubber): string {
  const safeContent = secrets.redact(content);
  if (typeof safeContent === 'string') return safeContent;
  if (Array.isArray(safeContent)) {
    const parts: string[] = [];
    for (const block of safeContent) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      else if (block?.type === 'tool_use') parts.push(`[tool_use: ${ block.name || 'tool' }]`);
      else if (block?.type === 'tool_result') parts.push('[tool_result]');
      else if (block?.type === 'image') parts.push('[image]');
    }
    return parts.join('\n');
  }
  if (safeContent == null) return '';
  try { return JSON.stringify(safeContent); } catch { return String(safeContent); }
}

/**
 * Build a compact transcript string from a list of {role, content} messages.
 * Keeps the most RECENT messages (that's where decisions/outcomes live), caps
 * each turn, and trims from the front to stay under the char budget.
 */
function buildTranscript(messages: Array<{ role?: string; content?: any }>, secrets: LogSecretScrubber): string {
  const recent = messages.slice(-MESSAGES_DEFAULT_LIMIT);
  const lines: string[] = [];
  for (const m of recent) {
    const role = secrets.scrub(String(m?.role || 'user')).toUpperCase();
    let text = secrets.scrub(renderMessageText(m?.content, secrets)).trim();
    if (!text) continue;
    if (text.length > PER_MESSAGE_CHAR_CAP) text = `${ text.slice(0, PER_MESSAGE_CHAR_CAP) }… [truncated]`;
    lines.push(`${ role }: ${ text }`);
  }
  let transcript = lines.join('\n\n');
  if (transcript.length > TRANSCRIPT_CHAR_BUDGET) {
    transcript = `… [earlier turns omitted]\n\n${ transcript.slice(-TRANSCRIPT_CHAR_BUDGET) }`;
  }
  return transcript;
}

type LogTranscript = {
  messages: Array<{ role?: string; content?: any }>;
  complete: boolean;
  incompleteReason?: string;
};

type TranscriptFileSystem = Pick<typeof fs, 'existsSync' | 'createReadStream'>;
type TranscriptLineReader = Pick<typeof readline, 'createInterface'>;

/** Reads durable conversation events, scrubbing credentials from every message, command, input and result. */
class ConversationLogTranscriptReader {
  constructor(
    private readonly fileSystem: TranscriptFileSystem = fs,
    private readonly lineReader: TranscriptLineReader = readline,
    private readonly secrets: LogSecretScrubber = new LogSecretScrubber(),
  ) {}

  async readLogTranscript(logFile: string): Promise<LogTranscript> {
    if (!this.fileSystem.existsSync(logFile)) {
      return { messages: [], complete: false, incompleteReason: `log file is missing (${ logFile })` };
    }

    const messages: Array<{ role?: string; content?: any }> = [];
    let malformedLines = 0;
    let sawCompletion = false;
    const fileStream = this.fileSystem.createReadStream(logFile, { encoding: 'utf-8' });
    const rl = this.lineReader.createInterface({ input: fileStream, crlfDelay: Infinity });

    try {
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let event: any;
        try {
          event = JSON.parse(trimmed);
        } catch {
          malformedLines++;
          continue;
        }

        if (event.type === 'message' && event.role && event.content != null) {
          messages.push({ role: event.role, content: this.scrubContent(event.content) });
        } else if (event.type === 'tool_call') {
          messages.push({ role: 'assistant', content: this.renderToolCall(event) });
        } else if (event.type === 'graph_completed') {
          sawCompletion = event.status === 'completed';
        }
      }
    } finally {
      rl.close();
    }

    const incompleteReason = malformedLines > 0
      ? `${ malformedLines } malformed JSONL line(s)`
      : (!sawCompletion ? 'no completed graph event' : undefined);

    return {
      messages,
      complete: !incompleteReason,
      ...(incompleteReason ? { incompleteReason } : {}),
    };
  }

  /** Message text is scrubbed; non-text blocks keep their shape with credential-named fields redacted. */
  private scrubContent(content: unknown): unknown {
    if (typeof content === 'string') return this.secrets.scrub(content);
    if (Array.isArray(content)) {
      return content.map(block => (block?.type === 'text' && typeof block.text === 'string'
        ? { ...block, text: this.secrets.scrub(block.text) }
        : this.secrets.redact(block)));
    }
    return this.secrets.redact(content);
  }

  private renderToolCall(event: any): string {
    const toolName = typeof event.toolName === 'string' && event.toolName.trim() ? this.secrets.scrub(event.toolName) : 'tool';
    const args = this.secrets.redact(event.args) as any;
    const command = args && typeof args === 'object' && typeof args.command === 'string' ? args.command : undefined;
    const extraArgs = command !== undefined && args && typeof args === 'object'
      ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'command'))
      : undefined;
    const extraInput = extraArgs && Object.keys(extraArgs).length > 0 ? ` · input: ${ this.stringify(extraArgs) }` : '';
    const inputSummary = command !== undefined
      ? `${ toolName === 'command_execution' ? 'Command' : `Command (${ toolName })` }: ${ command }${ extraInput }`
      : `Tool: ${ toolName }${ args == null ? '' : ` · input: ${ this.stringify(args) }` }`;
    const input = this.truncate(this.secrets.scrub(inputSummary));
    const result = event.result == null ? '' : ` · result: ${ this.truncate(this.secrets.scrub(this.stringifyResult(this.secrets.redact(event.result)))) }`;
    return `${ input }${ result }`;
  }

  private stringifyResult(result: unknown): string {
    if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
      const record = result as Record<string, unknown>;
      const parts: string[] = [];
      if (record.result != null) parts.push(this.stringify(record.result));
      if (record.error != null) parts.push(`error: ${ this.stringify(record.error) }`);
      if (parts.length > 0) return parts.join(' · ');
    }
    return this.stringify(result);
  }

  private stringify(value: unknown): string {
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
  }

  private truncate(value: string): string {
    const summary = value.trim();
    return summary.length > TOOL_STEP_SUMMARY_CHAR_CAP
      ? `${ summary.slice(0, TOOL_STEP_SUMMARY_CHAR_CAP) }… [truncated]`
      : summary;
  }
}

/**
 * Search Conversations Tool — search past chat conversations, browser visits,
 * and workflow executions stored in the conversation history database.
 */
export class SearchConversationsWorker extends BaseTool {
  name = '';
  description = '';
  private readonly secrets: LogSecretScrubber;
  private readonly logTranscriptReader: ConversationLogTranscriptReader;

  constructor(secrets = new LogSecretScrubber()) {
    super();
    this.secrets = secrets;
    this.logTranscriptReader = new ConversationLogTranscriptReader(fs, readline, secrets);
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    try {
      return this.scrubResponse(await this.performAction(input));
    } catch (error) {
      return this.scrubResponse({ successBoolean: false, responseString: `Conversation search failed: ${ (error as Error).message }` });
    }
  }

  private async performAction(input: any): Promise<ToolResponse> {
    const action = (input.action as string) || 'search';

    switch (action) {
      case 'search': {
        if (!input.query) {
          return { successBoolean: false, responseString: '"query" is required for search action.' };
        }

        const results = await ConversationHistoryModel.search(input.query);

        if (results.length === 0) {
          return {
            successBoolean: true,
            responseString: `No conversations found matching "${ input.query }".`,
          };
        }

        const lines = results.map((r: any) => {
          const date = new Date(r.last_active_at || r.created_at).toLocaleString();
          const status = r.status === 'active' ? '' : ` [${ r.status }]`;
          const ref = `id=${ r.id }${ r.thread_id ? ` thread=${ r.thread_id }` : '' }`;

          return `  [${ r.type }] ${ r.title || 'Untitled' } — ${ date }${ status }${ r.url ? ` (${ r.url })` : '' }\n      ${ ref }${ r.summary ? `\n      summary: ${ r.summary }` : '' }`;
        });

        return {
          successBoolean: true,
          responseString: `Found ${ results.length } conversation(s). Use action:"messages" with a threadId/id to read a transcript:\n${ lines.join('\n') }`,
        };
      }

      case 'recent': {
        const limit = input.limit || 20;
        const type = input.type || undefined;
        const results = await ConversationHistoryModel.getRecent(limit, type);

        if (results.length === 0) {
          return {
            successBoolean: true,
            responseString: `No recent conversations found${ type ? ` of type "${ type }"` : '' }.`,
          };
        }

        const lines = results.map((r: any) => {
          const date = new Date(r.last_active_at || r.created_at).toLocaleString();
          const ref = `id=${ r.id }${ r.thread_id ? ` thread=${ r.thread_id }` : '' }`;

          return `  [${ r.type }] ${ r.title || 'Untitled' } — ${ date } (${ r.message_count || 0 } msgs)${ r.url ? ` ${ r.url }` : '' }\n      ${ ref }`;
        });

        return {
          successBoolean: true,
          responseString: `${ results.length } recent conversation(s). Use action:"messages" with a threadId/id to read a transcript:\n${ lines.join('\n') }`,
        };
      }

      case 'get': {
        if (!input.id && !input.threadId) {
          return { successBoolean: false, responseString: '"id" or "threadId" is required for get action.' };
        }

        let record;

        if (input.threadId) {
          record = await ConversationHistoryModel.getByThread(input.threadId);
        } else {
          record = await ConversationHistoryModel.getById(input.id);
        }

        if (!record) {
          return {
            successBoolean: true,
            responseString: `No conversation found with ${ input.threadId ? `threadId "${ input.threadId }"` : `id "${ input.id }"` }.`,
          };
        }

        const details = [
          `ID: ${ record.id }`,
          `Type: ${ record.type }`,
          `Title: ${ record.title || 'Untitled' }`,
          `Status: ${ record.status }`,
          `Messages: ${ record.message_count || 0 }`,
          `Created: ${ new Date(record.created_at).toLocaleString() }`,
          `Last Active: ${ new Date(record.last_active_at).toLocaleString() }`,
          record.thread_id ? `Thread ID: ${ record.thread_id }` : null,
          record.url ? `URL: ${ record.url }` : null,
          record.summary ? `Summary: ${ record.summary }` : null,
          record.log_file ? `Log File: ${ record.log_file }` : null,
        ].filter(Boolean);

        return {
          successBoolean: true,
          responseString: details.join('\n'),
        };
      }

      case 'messages': {
        if (!input.id && !input.threadId) {
          return { successBoolean: false, responseString: '"id" or "threadId" is required for messages action.' };
        }

        // Resolve the conversation record (for the title header + to learn the
        // thread_id when only the history id was supplied).
        let record = null as Awaited<ReturnType<typeof ConversationHistoryModel.getByThread>> | null;
        if (input.threadId) {
          record = await ConversationHistoryModel.getByThread(input.threadId);
        } else if (input.id) {
          record = await ConversationHistoryModel.getById(input.id);
        }

        const title = record?.title || 'Untitled';
        // Candidate keys to look up the stored transcript, most-specific first.
        const threadKey = input.threadId || record?.thread_id || record?.id || input.id;
        const stateId   = input.id || record?.id;

        // 1) Primary source: the full desktop thread state from the unified
        //    store (conversation_messages payloads + conversation_history.thread_state).
        //    loadThreadState resolves a history id OR a thread id.
        let messages: Array<{ role?: string; content?: any }> = [];
        try {
          let threadState = null as any;
          if (stateId) threadState = await ConversationThreadStore.loadThreadState(stateId);
          if (!threadState && threadKey && threadKey !== stateId) threadState = await ConversationThreadStore.loadThreadState(threadKey);
          const arr = threadState?.thread?.messages;
          if (Array.isArray(arr)) messages = arr;
        } catch { /* fall through to relay mirror */ }

        // 2) Fallback: the mobile-relay mirror (claude_messages), keyed by conversation_id.
        if (messages.length === 0) {
          const convId = record?.id || input.id || input.threadId;
          if (convId) {
            try {
              const rows = await postgresClient.query<{ role: string; content: string }>(`
                SELECT role, content FROM claude_messages
                WHERE conversation_id = $1 AND deleted_at IS NULL
                ORDER BY created_at ASC
              `, [convId]);
              messages = rows.map(r => ({ role: r.role, content: r.content }));
            } catch { /* table may not exist on this install — non-fatal */ }
          }
        }

        // 3) Last-resort durable source: conversation_history.log_file. Keep
        // the incomplete marker explicit; a partial JSONL stream is evidence
        // of partial work, never a fabricated completed transcript.
        let logTranscript: LogTranscript | null = null;
        if (messages.length === 0 && record?.log_file) {
          logTranscript = await this.logTranscriptReader.readLogTranscript(record.log_file);
          messages = logTranscript.messages;
        }

        if (messages.length === 0) {
          const incomplete = logTranscript?.incompleteReason
            ? ` Incomplete transcript: ${ logTranscript.incompleteReason }.`
            : '';
          return {
            successBoolean: true,
            responseString: `${ incomplete || `No stored transcript found for ${ input.threadId ? `threadId "${ input.threadId }"` : `id "${ input.id }"` }.` }${ record ? ` (Conversation "${ title }" exists but its messages are not retrievable.)` : '' }`,
          };
        }

        const transcript = buildTranscript(messages, this.secrets);
        const completeness = logTranscript && !logTranscript.complete
          ? ` INCOMPLETE TRANSCRIPT: ${ logTranscript.incompleteReason }.`
          : '';
        const header = `Conversation: ${ title }${ record?.last_active_at ? ` — last active ${ new Date(record.last_active_at).toLocaleString() }` : '' } (${ messages.length } messages stored)${ completeness }`;

        return {
          successBoolean: true,
          responseString: `${ header }\n\n${ transcript }`,
        };
      }

      default:
        return { successBoolean: false, responseString: `Unknown action: ${ action }. Use search, recent, get, or messages.` };
    }
  }

  /** Scrub the complete tool response, including metadata added by future action paths. */
  private scrubResponse(response: ToolResponse): ToolResponse {
    return this.secrets.redact(response) as ToolResponse;
  }
}
