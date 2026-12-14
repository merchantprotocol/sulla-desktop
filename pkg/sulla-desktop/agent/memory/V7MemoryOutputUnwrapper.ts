// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { latestUserText } from '../utils/latestUserText';

/**
 * Unwraps data-only v7 memory/dreamer responses that a model wrapped in
 * <AGENT_DONE> tags or markdown code fences, and maps validation errors to
 * fixed-vocabulary codes that never leak transcript content into logs.
 */
export class V7MemoryOutputUnwrapper {
  private static readonly AGENT_DONE_ANCHORED = /^<AGENT_DONE>\s*([\s\S]*?)\s*<\/AGENT_DONE>$/i;
  private static readonly AGENT_DONE_COMPLETE = /<AGENT_DONE>([\s\S]*?)<\/AGENT_DONE>/i;
  private static readonly AGENT_DONE_TRUNCATED = /^<AGENT_DONE>\s*([\s\S]*)$/i;
  private static readonly CODE_FENCE = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

  static unwrap(response: string): string {
    let text = response.trim();
    // Preserve already-valid JSON verbatim so literal <AGENT_DONE> strings inside JSON are never mangled.
    if (text.startsWith('{') && text.endsWith('}')) {
      try {
        JSON.parse(text);
        return text;
      } catch { /* fall through to wrapper unwrapping */ }
    }
    const anchored = V7MemoryOutputUnwrapper.AGENT_DONE_ANCHORED.exec(text);
    if (anchored) {
      text = anchored[1].trim();
    } else {
      const complete = V7MemoryOutputUnwrapper.AGENT_DONE_COMPLETE.exec(text);
      if (complete) {
        text = complete[1].trim();
      } else {
        const truncated = V7MemoryOutputUnwrapper.AGENT_DONE_TRUNCATED.exec(text);
        if (truncated) text = truncated[1].trim();
      }
    }
    const fenced = V7MemoryOutputUnwrapper.CODE_FENCE.exec(text);
    if (fenced) text = fenced[1].trim();
    return text;
  }

  /** Maps validator exceptions to a fixed, transcript-safe diagnostic code. */
  static classifyValidationReason(reason: string): string {
    const text = String(reason || '');
    if (/unexpected token|unexpected end|unexpected non-whitespace|json|unterminated/i.test(text)) return 'invalid_json';
    if (/unknown subject slug/i.test(text)) return 'unknown_subject';
    if (/invalid id/i.test(text)) return 'invalid_id';
    if (/already exist|unique within/i.test(text)) return 'duplicate_id';
    if (/evidence/i.test(text)) return 'invalid_evidence';
    if (/unsupported fields/i.test(text)) return 'unsupported_fields';
    if (/exceeds limit/i.test(text)) return 'exceeds_limit';
    if (/origin=user_stated/i.test(text)) return 'invalid_origin';
    if (/supersedes/i.test(text)) return 'invalid_supersedes';
    if (/epoch milliseconds/i.test(text)) return 'invalid_timestamp';
    if (/unsupported (episode source|sentiment|item ptype)/i.test(text)) return 'unsupported_enum';
    if (/must be a non-empty string|must be an array|must be an object|must be boolean/i.test(text)) return 'invalid_field_type';
    return 'validation_error';
  }
}

/**
 * Filters out purely automated workflow-response and lifecycle/heartbeat wakes
 * from the post-turn v7 writer while preserving real human conversations (even
 * in user-interactive spawn-agent tabs) and delegated work turns.
 */
export class V7MemoryWriteFilter {
  private static readonly WORKFLOW_THREAD_PREFIXES = [
    'spawn-agent-workflow-node-',
    'workflow-subwf-',
  ];

  private static readonly AUTOMATED_PING_PATTERNS = [
    /^\[Direct child lifecycle notice\]/i,
    /^\[parent message from [^\]]+\]\s*(?:\[)?Direct child lifecycle notice/i,
    /^Orphaned child result:/i,
    /^Automatic\s+\d+-minute\s+heartbeat\b/i,
    /^Orchestrator heartbeat\s*\(automatic\b/i,
    /^Orchestrator wait completed:/i,
  ];

  static shouldSkip(threadId: string, messages: any[] | undefined): string | null {
    const normalizedId = String(threadId || '').trim();
    if (V7MemoryWriteFilter.WORKFLOW_THREAD_PREFIXES.some(prefix => normalizedId.startsWith(prefix))) {
      return 'workflow-thread';
    }
    const latest = latestUserText(messages, 500);
    if (!latest) return 'no-latest-user-text';
    if (V7MemoryWriteFilter.AUTOMATED_PING_PATTERNS.some(pattern => pattern.test(latest))) {
      return 'automated-ping';
    }
    return null;
  }
}
