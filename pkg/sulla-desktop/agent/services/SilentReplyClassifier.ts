// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Decides whether a turn's final text is a silent reply and nothing else.
 *
 * "[SILENT]" is the housekeeping token from prompts/sections/silentReply.ts.
 * It is a deliberate non-answer: never progress, never a delegated result.
 * Whitespace, the completion wrapper tags (AGENT_DONE / AGENT_BLOCKED /
 * AGENT_CONTINUE and their inner field tags), the wrapper's
 * "Needs user input:" line and a trailing citations block are not content.
 * Any other text is content, so a real answer that happens to mention the
 * token is never treated as silent. Text without the token is not silent
 * either: a truly empty turn keeps its own empty-turn handling.
 */
export class SilentReplyClassifier {
  private static readonly SILENT_TOKEN = /\[SILENT\]/i;
  private static readonly SILENT_TOKENS = /\[SILENT\]/gi;
  private static readonly WRAPPER_TAGS = /<\/?(?:AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|STATUS_REPORT|BLOCKER_REASON|UNBLOCK_REQUIREMENTS)>/g;
  private static readonly NEEDS_INPUT_LINE = /^[ \t]*Needs user input:[ \t]*(?:\[?(?:yes|no)(?:\/(?:yes|no))?\]?)?[ \t]*$/gim;
  private static readonly CITATIONS = /<citations>[\s\S]*?<\/citations>/gi;

  isSilentOnly(text: unknown): boolean {
    if (typeof text !== 'string' || !SilentReplyClassifier.SILENT_TOKEN.test(text)) return false;
    const remainder = text
      .replace(SilentReplyClassifier.CITATIONS, '')
      .replace(SilentReplyClassifier.SILENT_TOKENS, '')
      .replace(SilentReplyClassifier.WRAPPER_TAGS, '')
      .replace(SilentReplyClassifier.NEEDS_INPUT_LINE, '');
    return remainder.trim() === '';
  }
}
