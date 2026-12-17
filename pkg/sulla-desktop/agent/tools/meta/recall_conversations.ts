// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  ConversationContentRenderer,
  ConversationHistoryReader,
  type ConversationHistoryEvent,
} from '../../services/ConversationHistoryReader';
import { ToolCallSearchFormatter } from '../../services/ToolCallSearchFormatter';
import { ToolCallSearchService } from '../../services/ToolCallSearchService';
import { SessionTelemetryFacade } from '../../services/telemetry/SessionTelemetryFacade';
import {
  SessionTelemetryFormatter,
  type TelemetryOutputFormat,
} from '../../services/telemetry/SessionTelemetryFormatter';
import type { TelemetryResult } from '../../services/telemetry/TelemetryTypes';
import { BaseTool, ToolResponse } from '../base';

/**
 * RecallConversations Tool — list, search and read past conversations from
 * Postgres: the agent transcript (agent_transcript_messages) merged with the
 * chat store (conversation_messages). It never reads `~/sulla/logs` files, so
 * it returns the same conversation whether training logs are on or off and
 * after those files are deleted or edited.
 *
 * "search" covers message text AND every tool call any agent made (including
 * sub-agent and worker jobs), through the shared ToolCallSearchService, with
 * filters: tool, failedOnly, since/before, agent, jobId, conversationId and
 * excludeConversationIds (drops those conversations and every worker they
 * launched). `search_conversations` uses the same search.
 *
 * PERFORMANCE: this runs as an AWAITED subconscious lane that blocks the
 * primary agent, so every read is bounded by a statement time limit and a row
 * cap in the repositories, and transcript reads are tail-biased (recent turns
 * carry the decisions). Coverage limits are reported, never silent.
 *
 *   action: "list"     — the most recent conversations
 *   action: "search"   — find tool calls and messages across every agent's history
 *   action: "read"     — render one conversation's transcript by id
 *   action: "summary"  — bounded session/job-tree telemetry summary, top tools, diagnostics, and cost
 *   action: "timeline" — paginated chronological timeline with opaque `after`/`nextAfter` cursors
 *   action: "action"   — bounded single-action payload detail by `actionId`
 *   action: "cost"     — deterministic token/USD cost report and optional outcome unit economics
 */

const LIST_RESULT_LIMIT = 20;
const PER_MESSAGE_CHAR_CAP = 600;
const TRANSCRIPT_CHAR_BUDGET = 9000;
/** Newest message rows read for the `read` action (plus the opening user turn). */
const READ_MESSAGE_LIMIT = 400;
const TITLE_CHARS = 120;

/**
 * Automation threads that live alongside real conversations but are NOT
 * human↔Sulla dialogue — spawned sub-agent job prompts, workflow node runs,
 * routine executions and subconscious lanes. They dominate the corpus by count,
 * so `list` skips them. `search` does not: most tool calls happen in worker
 * threads. `read` accepts any id.
 */
const NON_CONVERSATION_ID_PREFIXES = [
  'spawn-agent',
  'workflow-playbook-node',
  'routine-exec',
  'agent-job',
  'subconscious',
] as const;

interface RecalledMessage { role: string; text: string; ts: string | null }

/** Formats recalled messages into the compact text the recall lane returns. */
class RecallTranscriptFormatter {
  constructor(private readonly renderer: ConversationContentRenderer) {}

  messages(events: ConversationHistoryEvent[]): RecalledMessage[] {
    const out: RecalledMessage[] = [];
    for (const event of events) {
      if (event.type !== 'message') continue;
      const text = this.renderer.messageText(event.event).trim();
      if (!text) continue;
      out.push({ role: String(event.role || 'user'), text, ts: event.ts });
    }
    return out;
  }

  title(text: string | undefined): string {
    const flat = (text ?? '').replace(/\s+/g, ' ').trim();
    return flat.length > TITLE_CHARS ? `${ flat.slice(0, TITLE_CHARS) }…` : flat;
  }

  when(ts: string | null | undefined): string {
    if (!ts) return 'unknown date';
    const millis = Date.parse(ts);
    return Number.isFinite(millis) ? new Date(millis).toLocaleString() : 'unknown date';
  }

  transcript(messages: RecalledMessage[]): string {
    const lines: string[] = [];
    for (const message of messages) {
      let text = message.text.replace(/\s+$/g, '');
      if (text.length > PER_MESSAGE_CHAR_CAP) text = `${ text.slice(0, PER_MESSAGE_CHAR_CAP) }… [truncated]`;
      lines.push(`${ message.role.toUpperCase() }: ${ text }`);
    }
    let transcript = lines.join('\n\n');
    if (transcript.length > TRANSCRIPT_CHAR_BUDGET) {
      transcript = `… [earlier turns omitted]\n\n${ transcript.slice(-TRANSCRIPT_CHAR_BUDGET) }`;
    }
    return transcript;
  }
}

export class RecallConversationsWorker extends BaseTool {
  name = '';
  description = '';

  private readonly formatter: RecallTranscriptFormatter;
  private readonly searchFormatter = new ToolCallSearchFormatter('action:"read"');

  constructor(
    private readonly history: ConversationHistoryReader = new ConversationHistoryReader(),
    renderer: ConversationContentRenderer = new ConversationContentRenderer(),
    private readonly searchService: ToolCallSearchService = new ToolCallSearchService(),
    private readonly telemetryFacade: SessionTelemetryFacade = new SessionTelemetryFacade(),
    private readonly telemetryFormatter: SessionTelemetryFormatter = new SessionTelemetryFormatter(),
  ) {
    super();
    this.formatter = new RecallTranscriptFormatter(renderer);
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const action = (input?.action as string) || 'search';
    try {
      switch (action) {
      case 'list': return await this.list(input);
      case 'search': return await this.search(input);
      case 'read': return await this.read(input);
      case 'summary':
        return await this.runTelemetryAction(
          input,
          () => this.telemetryFacade.getSummary(input),
          (report, format) => this.telemetryFormatter.formatSummary(report, format),
        );
      case 'timeline':
        return await this.runTelemetryAction(
          input,
          () => this.telemetryFacade.getTimeline(input),
          (report, format) => this.telemetryFormatter.formatTimeline(report, format),
        );
      case 'action':
        return await this.runTelemetryAction(
          input,
          () => this.telemetryFacade.getActionDetail(input),
          (report, format) => this.telemetryFormatter.formatActionDetail(report, format),
        );
      case 'cost':
        return await this.runTelemetryAction(
          input,
          () => this.telemetryFacade.getCostReport(input),
          (report, format) => this.telemetryFormatter.formatCostReport(report, format),
        );
      default:
        return {
          successBoolean: false,
          responseString: `Unknown action: ${ action }. Use "list", "search", "read", "summary", "timeline", "action", or "cost".`,
        };
      }
    } catch (error) {
      return { successBoolean: false, responseString: `recall_conversations failed: ${ (error as Error).message }` };
    }
  }

  private async runTelemetryAction<T>(
    input: any,
    execute: () => Promise<TelemetryResult<T>>,
    formatValue: (value: T, format: TelemetryOutputFormat) => string,
  ): Promise<ToolResponse> {
    const formatResult = this.telemetryFormatter.resolveFormat(input?.format);
    if (!formatResult.ok) {
      return {
        successBoolean: false,
        responseString: this.telemetryFormatter.formatError(formatResult.error, 'json'),
      };
    }

    const format = formatResult.value;
    const result = await execute();
    if (!result.ok) {
      return {
        successBoolean: false,
        responseString: this.telemetryFormatter.formatError(result.error, format),
      };
    }

    return {
      successBoolean: true,
      responseString: formatValue(result.value, format),
    };
  }

  private async list(input: any): Promise<ToolResponse> {
    const limit = Math.max(1, Math.min(Number(input.limit) || LIST_RESULT_LIMIT, 50));
    const { threads, scanCapped } = await this.history.listRecentConversations({
      limit,
      excludeThreadPrefixes: NON_CONVERSATION_ID_PREFIXES,
    });
    if (threads.length === 0) return { successBoolean: true, responseString: 'No past conversations found.' };

    const ids = threads.map(thread => thread.threadId);
    const [firstUser, counts] = await Promise.all([this.history.firstUserMessages(ids), this.history.countMessages(ids)]);
    const lines = threads.map((thread) => {
      const first = firstUser.get(thread.threadId);
      const title = first ? this.formatter.title(this.formatter.messages([first])[0]?.text) : '';
      return `- id=${ thread.threadId } — last active ${ this.formatter.when(thread.lastEventAt) } (${ counts.get(thread.threadId) ?? 0 } msgs)\n    "${ title }"`;
    });
    const coverage = scanCapped ? '\n(Coverage: only the most recent transcript activity was scanned.)' : '';
    return {
      successBoolean: true,
      responseString: `${ threads.length } recent conversation(s). Call action:"read" with an id to read the transcript:\n${ lines.join('\n') }${ coverage }`,
    };
  }

  /** Tool calls and message text across every agent's history, with filters. Never throws. */
  private async search(input: any): Promise<ToolResponse> {
    const outcome = await this.searchService.searchInput(input ?? {});
    if (!outcome.ok) return { successBoolean: false, responseString: outcome.message };
    const result = outcome.result;
    if (this.searchFormatter.isEmpty(result)) {
      const notes = result.notes.length ? `\n${ result.notes.map(note => `- ${ note }`).join('\n') }` : '';
      return { successBoolean: true, responseString: `No tool calls or past conversations match ${ this.searchFormatter.describe(result) }.${ notes }` };
    }
    return { successBoolean: true, responseString: this.searchFormatter.format(result) };
  }

  private async read(input: any): Promise<ToolResponse> {
    const id = String(input.id || '').trim();
    if (!id) return { successBoolean: false, responseString: '"id" is required for read action (get one from action:"search" or action:"list").' };

    const events = await this.history.readConversation(id, { eventTypes: ['message'], limit: READ_MESSAGE_LIMIT, fromEnd: true });
    let messages = this.formatter.messages(events);
    if (messages.length === 0) return { successBoolean: true, responseString: `No stored conversation found for id "${ id }".` };

    let truncatedNote = '';
    if (events.length >= READ_MESSAGE_LIMIT) {
      const opening = (await this.history.firstUserMessages([id])).get(id);
      const openingMessage = opening ? this.formatter.messages([opening]) : [];
      if (openingMessage[0] && openingMessage[0].text !== messages[0]?.text) messages = [...openingMessage, ...messages];
      truncatedNote = '\n[Long conversation — showing the opening turn and the most recent turns only.]';
    }

    const firstUser = messages.find(message => message.role === 'user') ?? messages[0];
    const header = `Conversation ${ id } — started ${ this.formatter.when(messages[0]?.ts) }\nTitle: "${ this.formatter.title(firstUser?.text) }"${ truncatedNote }`;
    return { successBoolean: true, responseString: `${ header }\n\n${ this.formatter.transcript(messages) }` };
  }
}
