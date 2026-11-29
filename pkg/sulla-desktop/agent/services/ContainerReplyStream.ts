// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { StreamSegmentPolicy } from './StreamSegmentPolicy';
import { stripProtocolTagsStreaming } from '../utils/stripProtocolTags';

export type ContainerReplyDisposition = 'interim' | 'final';
export type ContainerReplyEmit = (
  content: string,
  kind: 'streaming' | 'streaming_complete' | 'thinking',
  replyStreamId?: string,
  replyDisposition?: ContainerReplyDisposition,
) => void;

/**
 * Forwards a containerised agent's provider events (Claude stream-json or
 * Codex JSON) to the parent chat as reply bubbles and activity rows, using
 * the same segment rules as the in-process BaseNode stream. Text closed by
 * tool work is completed as `interim`; the run's last visible bubble is
 * completed as `final`, so Brief shows the end of the answer and nothing else.
 */
export class ContainerReplyStream {
  private static readonly THROTTLE_MS = 50;

  private text = '';
  private lastFlushAt = 0;
  private finalizedId: string | undefined;

  constructor(
    private readonly emit: ContainerReplyEmit,
    private readonly segments: StreamSegmentPolicy,
    private readonly now: () => number = () => Date.now(),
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
    if (nested?.type === 'message_stop') this.segments.providerBoundary();
    if (nested?.type === 'content_block_start' && nested.content_block?.type === 'tool_use') {
      this.tool(`Using ${ nested.content_block.name ?? 'a tool' }`);
    }
    if (event?.type === 'user' && Array.isArray(event.message?.content) &&
      event.message.content.some((block: any) => block?.type === 'tool_result')) {
      this.tool('');
    }
  }

  /** End of the run (success, error or stop): mark the last visible bubble final once. */
  close(): void {
    this.flush(true);
    const visible = this.segments.visibleSegmentIds;
    const finalId = visible.includes(this.segments.currentSegmentId) ? this.segments.currentSegmentId : visible.at(-1);
    if (finalId && finalId !== this.finalizedId) {
      this.finalizedId = finalId;
      this.emit('', 'streaming_complete', finalId, 'final');
    }
    this.text = '';
    this.segments.rotate();
  }

  /** Tool work interrupts the reply: complete the open bubble as interim and start a new one. */
  private closeForToolWork(): void {
    this.flush(true);
    if (this.segments.visibleSegmentIds.includes(this.segments.currentSegmentId)) {
      this.emit('', 'streaming_complete', this.segments.currentSegmentId, 'interim');
    }
    this.text = '';
    this.segments.rotate();
  }

  private append(text: string): void {
    if (text) this.text += this.segments.prefixFor(text, this.text) + text;
  }

  private flush(force = false): void {
    const at = this.now();
    if (!force && at - this.lastFlushAt < ContainerReplyStream.THROTTLE_MS) return;
    this.lastFlushAt = at;
    const content = stripProtocolTagsStreaming(this.text);
    if (!content.trim()) return;
    this.emit(content, 'streaming', this.segments.currentSegmentId);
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
