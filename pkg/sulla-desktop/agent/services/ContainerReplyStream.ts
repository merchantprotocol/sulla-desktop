// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { StreamSegmentPolicy } from './StreamSegmentPolicy';
import { stripProtocolTagsStreaming } from '../utils/stripProtocolTags';

export type ContainerReplyDisposition = 'interim' | 'final';
/** How the container run ended. Only a completed run has a final answer. */
export type ContainerRunOutcome = 'completed' | 'failed' | 'stopped';
export type ContainerReplyEmit = (
  content: string,
  kind: 'streaming' | 'streaming_complete' | 'thinking',
  replyStreamId?: string,
  replyDisposition?: ContainerReplyDisposition,
  replySegment?: number,
) => void;

/**
 * Filters a container's reply text before it is shown. The channel-tag router
 * holds whole `<channel:…>` blocks across chunks and bubbles, delivers each
 * once, and returns only what may be shown (prose and A2A markers).
 */
export interface ContainerReplyTextRouter {
  /** Visible part of `text`; a partial block is held until it closes. */
  route(text: string): string;
  /** End of the run: release anything still held, literally. */
  release(): string;
}

/** Default router: every chunk is shown as-is. */
class PassThroughReplyText implements ContainerReplyTextRouter {
  route(text: string): string { return text; }
  release(): string { return ''; }
}

/**
 * Forwards a containerised agent's provider events (Claude stream-json or
 * Codex JSON) to the parent chat as reply bubbles and activity rows, using
 * the same segment rules as the in-process BaseNode stream. Text closed by
 * tool work is completed as `interim`. When the run completes, its last
 * visible bubble is completed as `final`, so Brief shows the end of the
 * answer and nothing else. A failed or stopped run has no answer: its open
 * bubble is completed as `interim`, so Brief never shows partial text.
 */
export class ContainerReplyStream {
  private static readonly THROTTLE_MS = 50;
  /**
   * Every bubble has its own id, so each is segment 0 of that id. Numbering it
   * lets the chat treat id + segment as the bubble's identity: a chunk that
   * arrives after another tool card sealed the bubble updates it, never copies it.
   */
  private static readonly SEGMENT = 0;

  private text = '';
  private lastFlushAt = 0;
  private finalizedId: string | undefined;

  constructor(
    private readonly emit: ContainerReplyEmit,
    private readonly segments: StreamSegmentPolicy,
    private readonly now: () => number = () => Date.now(),
    private readonly router: ContainerReplyTextRouter = new PassThroughReplyText(),
  ) {}

  /** Map one parsed provider event to transcript output. */
  handleProviderEvent(event: any): void {
    if (event?.type === 'thread.started') this.status('Session started — calling model');
    if ((event?.type === 'item.started' || event?.type === 'item.completed') && event.item) {
      const item = event.item;
      const kind = item.item_type ?? item.type;
      if (kind === 'agent_message' && event.type === 'item.completed' && typeof item.text === 'string') {
        this.append(item.text);
        this.flush(true);
        this.segments.providerBoundary();
      } else if (event.type === 'item.started') {
        if (kind === 'command_execution') this.tool(typeof item.command === 'string' ? `$ ${ item.command.slice(0, 120) }` : 'Running a shell command');
        else if (kind === 'file_change') this.tool('Editing files');
        else if (kind === 'mcp_tool_call') this.tool(`Using ${ item.tool ?? 'a tool' }`);
        else if (kind === 'web_search') this.tool(`Searching web${ item.query ? `: ${ String(item.query).slice(0, 100) }` : '' }`);
      }
    }
    const nested = event?.event;
    if (nested?.type === 'content_block_delta' && nested.delta?.type === 'text_delta' && typeof nested.delta.text === 'string') {
      this.append(nested.delta.text);
      this.flush();
    }
    if (nested?.type === 'content_block_delta' && nested.delta?.type === 'thinking_delta' && typeof nested.delta.thinking === 'string') {
      this.status(`💭 ${ nested.delta.thinking.replace(/\s+/g, ' ').trim().slice(0, 220) }`);
    }
    if (nested?.type === 'message_stop') {
      // The message is complete: show its throttled tail now, not at container cleanup.
      this.flush(true);
      this.segments.providerBoundary();
    }
    if (event?.type === 'result') this.flush(true);
    if (nested?.type === 'content_block_start' && nested.content_block?.type === 'tool_use') {
      this.tool(`Using ${ nested.content_block.name ?? 'a tool' }`);
    }
    if (event?.type === 'user' && Array.isArray(event.message?.content) &&
      event.message.content.some((block: any) => block?.type === 'tool_result')) {
      this.tool('');
    }
  }

  /**
   * End of the run. A completed run marks its last visible bubble final once;
   * a failed or stopped run completes its open bubble as interim.
   */
  close(outcome: ContainerRunOutcome): void {
    this.appendVisible(this.router.release());
    if (outcome !== 'completed') {
      this.closeForToolWork();
      return;
    }
    this.flush(true);
    const visible = this.segments.visibleSegmentIds;
    const finalId = visible.includes(this.segments.currentSegmentId) ? this.segments.currentSegmentId : visible.at(-1);
    if (finalId && finalId !== this.finalizedId) {
      this.finalizedId = finalId;
      this.emit('', 'streaming_complete', finalId, 'final', ContainerReplyStream.SEGMENT);
    }
    this.text = '';
    this.segments.rotate();
  }

  /** Complete the open bubble as interim (tool work, or a run that ended without an answer) and start a new one. */
  private closeForToolWork(): void {
    this.flush(true);
    if (this.segments.visibleSegmentIds.includes(this.segments.currentSegmentId)) {
      this.emit('', 'streaming_complete', this.segments.currentSegmentId, 'interim', ContainerReplyStream.SEGMENT);
    }
    this.text = '';
    this.segments.rotate();
  }

  private append(text: string): void {
    if (text) this.appendVisible(this.router.route(text));
  }

  private appendVisible(text: string): void {
    if (text) this.text += this.segments.prefixFor(text, this.text) + text;
  }

  private flush(force = false): void {
    const at = this.now();
    if (!force && at - this.lastFlushAt < ContainerReplyStream.THROTTLE_MS) return;
    this.lastFlushAt = at;
    const content = stripProtocolTagsStreaming(this.text);
    if (!content.trim()) return;
    this.emit(content, 'streaming', this.segments.currentSegmentId, undefined, ContainerReplyStream.SEGMENT);
    this.segments.markVisible();
  }

  /** Visible tool work closes an open text bubble; the next text starts a new one. */
  private tool(message: string): void {
    if (this.segments.toolWork()) this.closeForToolWork();
    if (message) this.emit(message, 'thinking');
  }

  /** Thinking/status rows leave the bubble open so continuous prose stays together. */
  private status(message: string): void {
    if (!message) return;
    this.flush(true);
    this.emit(message, 'thinking');
  }
}
