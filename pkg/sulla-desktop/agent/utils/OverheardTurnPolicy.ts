// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { isOverheardProtocolTurn, stripProtocolTagsForUi, stripProtocolTagsStreaming } from './stripProtocolTags';

import type { ChatMode } from '../controllers/ChatController';
import type { BaseThreadState } from '../nodes/Graph';

type ThreadStateLike = Pick<BaseThreadState, 'metadata'> | null | undefined;
type TurnMessageLike = { metadata?: Record<string, unknown> } | null | undefined;

/**
 * Single-responsibility policy governing canonical ChatMode derivation and
 * `<overheard>` silent-turn handling across streaming, transcript persistence,
 * and interactive reply enforcement.
 *
 * Only always-listening voice turns (`chatMode === 'voice'`) may use silent
 * `<overheard>` suppression. Non-voice desktop chat turns — including chat
 * heartbeat wakes and `secretary` / `intake` modes — surface overheard-only
 * output cleanly without raw protocol tags.
 */
export class OverheardTurnPolicy {
  private static readonly OVERHEARD_PATTERN = '<overheard>([\\s\\S]*?)<\\/overheard>';

  /** Canonical derivation of ChatMode from thread state metadata. */
  resolveChatMode(state?: ThreadStateLike): ChatMode {
    const metadata = (state?.metadata ?? {}) as Record<string, unknown>;
    const inputSource = String(metadata.inputSource ?? '').trim().toLowerCase();
    const voiceMode = String(metadata.voiceMode ?? '').trim().toLowerCase();

    // 'voice' is what the chat surfaces send for spoken turns; 'microphone' is the
    // sensory/relay spelling. Both mean the user is talking — answer in voice mode
    // unless an explicit secretary/intake voice mode is active.
    if (inputSource === 'microphone' || inputSource === 'voice') {
      return (voiceMode === 'secretary' || voiceMode === 'intake') ? voiceMode : 'voice';
    }
    // Only the periodic transcript analysis (or explicit secretary voiceMode) is an
    // extraction turn. Wake-word commands and private messages from the Secretary tab
    // ('secretary-wake', 'secretary-chat') get a normal text reply.
    if (inputSource === 'secretary-analysis' || voiceMode === 'secretary') {
      return 'secretary';
    }
    return 'text';
  }

  /** Strictly true only for always-listening voice turns (`chatMode === 'voice'`). */
  allowsSilentOverheard(state?: ThreadStateLike): boolean {
    return this.resolveChatMode(state) === 'voice';
  }

  /**
   * True when the current turn originated from a desktop chat heartbeat wake
   * (`source === 'agent_heartbeat'`), never matching broad `inputSource === 'system'`.
   */
  isDesktopChatHeartbeatTurn(state?: ThreadStateLike, replyTurnMessage?: TurnMessageLike): boolean {
    const turnSource = typeof replyTurnMessage?.metadata?.source === 'string'
      ? replyTurnMessage.metadata.source.trim().toLowerCase()
      : '';
    if (turnSource === 'agent_heartbeat') return true;

    const stateMetadata = (state?.metadata ?? {}) as Record<string, unknown>;
    const stateSource = typeof stateMetadata.source === 'string'
      ? stateMetadata.source.trim().toLowerCase()
      : '';
    return stateSource === 'agent_heartbeat';
  }

  /**
   * Extract inner text from all `<overheard>...</overheard>` blocks using a fresh
   * stateless regex, stripping nested protocol tags and joining non-empty blocks.
   */
  extractOverheardText(raw: string | null | undefined): string {
    if (!raw) return '';
    const regex = new RegExp(OverheardTurnPolicy.OVERHEARD_PATTERN, 'gi');
    const blocks: string[] = [];
    for (const match of raw.matchAll(regex)) {
      const cleaned = stripProtocolTagsForUi(match[1] ?? '').trim();
      if (cleaned) blocks.push(cleaned);
    }
    return blocks.join('\n\n');
  }

  /**
   * Normalize a non-voice assistant reply for UI/transcript display.
   * Preserves visible prose verbatim when present (so mixed visible text +
   * `<overheard>` never duplicates or leaks raw tags); unwraps `<overheard>`
   * only when no other visible text remains.
   */
  normalizeNonVoiceOverheard(raw: string | null | undefined): string {
    if (!raw) return '';
    const stripped = stripProtocolTagsForUi(raw);
    if (stripped.trim()) return stripped;
    if (isOverheardProtocolTurn(raw)) {
      return this.extractOverheardText(raw);
    }
    return '';
  }

  /**
   * Resolve segment-close text during streaming. Keeps mid-token stripping
   * untouched while unwrapping overheard-only segments on non-voice turns.
   */
  resolveSegmentFlushText(state: ThreadStateLike, displayBuffer: string | null | undefined): {
    text:          string;
    fromOverheard: boolean;
  } {
    if (!displayBuffer) return { text: '', fromOverheard: false };
    const stripped = stripProtocolTagsStreaming(displayBuffer);
    if (stripped.trim()) {
      return { text: stripped, fromOverheard: false };
    }
    if (!this.allowsSilentOverheard(state) && isOverheardProtocolTurn(displayBuffer)) {
      const extracted = this.extractOverheardText(displayBuffer);
      if (extracted) {
        return { text: extracted, fromOverheard: true };
      }
    }
    return { text: '', fromOverheard: false };
  }

  /**
   * Splice unwrapped overheard-only stream segments into the assembled provider
   * reply content so persisted transcript history matches streamed segments
   * without duplicating earlier prose, touching mixed-segment `<overheard>`
   * blocks, or removing completion wrappers (`<AGENT_DONE>` etc.).
   */
  materializeUnwrappedSegments(replyContent: string, unwrappedRawSegments: readonly string[]): string {
    if (!replyContent || unwrappedRawSegments.length === 0) return replyContent;
    let updated = replyContent;
    let searchEnd = updated.length;

    for (let i = unwrappedRawSegments.length - 1; i >= 0; i--) {
      const rawSegment = unwrappedRawSegments[i];
      const matches = [...rawSegment.matchAll(new RegExp(OverheardTurnPolicy.OVERHEARD_PATTERN, 'gi'))];
      if (matches.length === 0) continue;
      const extracted = this.extractOverheardText(rawSegment);
      if (!extracted) continue;

      const firstMatch = matches[0];
      const lastMatch = matches[matches.length - 1];
      const spanStart = firstMatch.index ?? -1;
      const spanEnd = (lastMatch.index ?? -1) + lastMatch[0].length;
      if (spanStart >= 0 && spanEnd > spanStart) {
        const rawSpan = rawSegment.slice(spanStart, spanEnd);
        const targetIndex = updated.lastIndexOf(rawSpan, Math.max(0, searchEnd - rawSpan.length));
        if (targetIndex >= 0 && targetIndex + rawSpan.length <= searchEnd) {
          updated = updated.slice(0, targetIndex) + extracted + updated.slice(targetIndex + rawSpan.length);
          searchEnd = targetIndex;
          continue;
        }
      }

      // Fallback when extractors altered whitespace between blocks in displayBuffer:
      // replace individual matched <overheard> blocks in reverse order within searchEnd.
      let blockEnd = searchEnd;
      for (let m = matches.length - 1; m >= 0; m--) {
        const blockRaw = matches[m][0];
        const blockText = stripProtocolTagsForUi(matches[m][1] ?? '').trim();
        const blockIndex = updated.lastIndexOf(blockRaw, Math.max(0, blockEnd - blockRaw.length));
        if (blockIndex >= 0 && blockIndex + blockRaw.length <= blockEnd) {
          updated = updated.slice(0, blockIndex) + blockText + updated.slice(blockIndex + blockRaw.length);
          blockEnd = blockIndex;
        }
      }
      searchEnd = blockEnd;
    }

    return updated;
  }
}
