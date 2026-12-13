// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * stripProtocolTags — remove internal agent protocol XML wrappers from text.
 *
 * The agent is instructed to emit AGENT_DONE / AGENT_BLOCKED / AGENT_CONTINUE
 * wrappers as control signals.  These must NEVER leak into user-visible output,
 * stored conversation messages, or training data.
 *
 * Implemented as a single-pass Layered Scoped Scanner with 4 orthogonal
 * primitives (zero sentinel strings, zero post-hoc unmask loops):
 *   1. Protocol-Aware Fence Line Classifier
 *   2. Scoped Wrapper-Closer Finder (hidden wrappers + leading formatted DONE)
 *   3. Single-Pass Outer Scanner
 *   4. Thin Public Facade
 */

const PROTOCOL_WRAPPER_TAGS = [
  'agent_done', 'agent_blocked', 'agent_continue', 'abort_workflow', 'overheard', 'speak', 'citations',
] as const;
type ProtocolWrapperTag = typeof PROTOCOL_WRAPPER_TAGS[number];

const INNER_PROTOCOL_TAGS = [
  'status_report', 'status_message', 'key_result', 'blocker_reason', 'unblock_requirements',
] as const;

const INLINE_STREAM_PROTOCOL_TAGS = [...PROTOCOL_WRAPPER_TAGS, ...INNER_PROTOCOL_TAGS] as const;

const WRAPPER_TAG_ALT = PROTOCOL_WRAPPER_TAGS.join('|');
const INNER_TAG_ALT = INNER_PROTOCOL_TAGS.join('|');
const INLINE_STREAM_TAG_ALT = INLINE_STREAM_PROTOCOL_TAGS.join('|');

const WRAPPER_OPENERS = PROTOCOL_WRAPPER_TAGS.map(tag => `<${ tag }`);
const MAX_WRAPPER_OPENER_LEN = Math.max(...WRAPPER_OPENERS.map(o => o.length));
const INLINE_STREAM_PROTOCOL_OPENERS = INLINE_STREAM_PROTOCOL_TAGS.map(tag => `<${ tag }`);
const INLINE_STREAM_INNER_CLOSING_OPENERS = INNER_PROTOCOL_TAGS.map(tag => `</${ tag }`);

const STRICT_WRAPPER_OPEN_RE = new RegExp(`<(?:${ WRAPPER_TAG_ALT })>`, 'i');
const PARTIAL_WRAPPER_START_RE = new RegExp(`<(${ WRAPPER_TAG_ALT })\\b`, 'i');
const LINE_PROTOCOL_WRAPPER_RE = new RegExp(`^[ \\t]*<(?:(?:${ WRAPPER_TAG_ALT })\\b|/(?:${ WRAPPER_TAG_ALT })>)`, 'i');
const GLUED_CLOSER_TRAIL_RE = new RegExp(`^[ \\t]*</(?:${ WRAPPER_TAG_ALT })>`, 'i');
const PROTOCOL_CLOSER_LINE_PREFIX_RE = new RegExp(
  `^(?:(?:[ \\t]*>)*[ \\t]*(?:\`{3,}|~{3,}))?[ \\t]*(?:</?(?:${ WRAPPER_TAG_ALT })>[ \\t]*)*$`, 'i',
);
const PROTOCOL_CLOSER_LINE_SUFFIX_RE = new RegExp(`^[ \\t]*(?:\\r?$|</?(?:${ WRAPPER_TAG_ALT })>)`, 'i');
const PURE_INLINE_TAG_MENTION_RE = /^`+\s*`?<[a-z_]+>`?\s*`+$/i;
const INLINE_STREAM_COMPLETE_TAG_RE = new RegExp(`^<(?:${ INLINE_STREAM_TAG_ALT })>[ \\t\`]*$`);
const INLINE_STREAM_CLOSING_INNER_SINGLE_RE = new RegExp(`^<\\/(?:${ INNER_TAG_ALT })>$`);
const INLINE_STREAM_CLOSING_INNER_MULTI_RE = new RegExp(`^<\\/(?:${ INNER_TAG_ALT })>[ \\t\`]*$`);
const DONE_FORBIDDEN_TAG_SRC = '<(?:overheard|agent_done|agent_blocked|agent_continue|abort_workflow|speak|key_result|blocker_reason|unblock_requirements|status_report|status_message)\\b';
const A2A_MARKER_RE = /⟦SULLA_A2A:([A-Za-z0-9_-]+)⟧/g;

type FenceChar = '`' | '~';

interface ParsedFenceLine {
  lineStart:  number;
  lineEnd:    number;
  quoteDepth: number;
  fenceChar:  FenceChar;
  fenceLen:   number;
  fenceEnd:   number;
  trail:      string;
}

interface ScannedFence {
  open:           ParsedFenceLine;
  contentStart:   number;
  closeLineStart: number;
  closed:         boolean;
  blockEnd:       number;
  gluedCloser:    boolean;
}

interface CloserLookaheadOptions {
  requireCloserLine: boolean;
  trackOpenPairing:  boolean;
  streaming:         boolean;
}

interface LeadingDoneScanResult {
  closeStart:      number;
  closeEnd:        number;
  bodyEnd:         number;
  proseEnd:        number;
  hasForbiddenTag: boolean;
}

interface ScanOuterResult {
  text:         string;
  changed:      boolean;
  hasOverheard: boolean;
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, ch => ch.toLowerCase());
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 1;
}

function isBalancedTagInside(bodyLower: string, openTag: string, closeTag: string): { hasClose: boolean; balanced: boolean } {
  const firstClose = bodyLower.indexOf(closeTag);
  if (firstClose === -1) return { hasClose: false, balanced: false };
  const firstOpen = bodyLower.indexOf(openTag);
  return { hasClose: true, balanced: firstOpen !== -1 && firstOpen < firstClose };
}

// ─── Primitive 1: Protocol-Aware Fence Line Classifier ──────────────────────

function parseFenceLine(text: string, lineStart: number, lineEnd: number): ParsedFenceLine | null {
  const contentEnd = lineEnd > lineStart && text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
  let pos = lineStart;
  let quoteDepth = 0;
  while (pos < contentEnd) {
    while (pos < contentEnd && (text[pos] === ' ' || text[pos] === '\t')) pos++;
    if (pos < contentEnd && text[pos] === '>') {
      quoteDepth++;
      pos++;
      continue;
    }
    break;
  }
  const ch = pos < contentEnd ? text[pos] : '';
  if (ch !== '`' && ch !== '~') return null;

  let fenceEnd = pos;
  while (fenceEnd < contentEnd && text[fenceEnd] === ch) fenceEnd++;
  const fenceLen = fenceEnd - pos;
  if (fenceLen < 3) return null;

  return {
    lineStart, lineEnd, quoteDepth, fenceChar: ch, fenceLen, fenceEnd, trail: text.slice(fenceEnd, contentEnd),
  };
}

function isValidFenceOpener(line: ParsedFenceLine): boolean {
  // CommonMark backtick info-string rule + Invariants I1 & I2.
  if (line.fenceChar === '`' && line.trail.includes('`')) return false;
  if (GLUED_CLOSER_TRAIL_RE.test(line.trail)) return false;
  if (STRICT_WRAPPER_OPEN_RE.test(line.trail)) return false;
  return true;
}

function isClosingFenceLine(
  line: ParsedFenceLine,
  open: ParsedFenceLine,
  allowPartialDoneAtEof: boolean,
  textLength: number,
): { end: number; gluedCloser: boolean } | null {
  if (line.quoteDepth !== open.quoteDepth || line.fenceChar !== open.fenceChar || line.fenceLen < open.fenceLen) {
    return null;
  }
  if (/^[ \t]*$/.test(line.trail)) return { end: line.lineEnd, gluedCloser: false };
  // Invariant I1: terminate fence BEFORE a glued closing protocol wrapper tag.
  if (GLUED_CLOSER_TRAIL_RE.test(line.trail)) return { end: line.fenceEnd, gluedCloser: true };
  if (allowPartialDoneAtEof && line.lineEnd === textLength) {
    const trimmed = line.trail.replace(/^[ \t]+/, '');
    if (trimmed.startsWith('<') && '</agent_done>'.startsWith(asciiLower(trimmed))) {
      return { end: line.fenceEnd, gluedCloser: true };
    }
  }
  return null;
}

function scanFenceFrom(text: string, start: number, allowPartialDoneAtEof = false): ScannedFence | null {
  if (start > 0 && text[start - 1] !== '\n') return null;
  const headerNl = text.indexOf('\n', start);
  const open = parseFenceLine(text, start, headerNl === -1 ? text.length : headerNl);
  if (!open || !isValidFenceOpener(open)) return null;
  if (headerNl === -1) {
    return {
      open, contentStart: text.length, closeLineStart: text.length, closed: false, blockEnd: text.length, gluedCloser: false,
    };
  }

  const contentStart = headerNl + 1;
  let lineStart = contentStart;
  while (lineStart < text.length) {
    const nextNl = text.indexOf('\n', lineStart);
    const candidate = parseFenceLine(text, lineStart, nextNl === -1 ? text.length : nextNl);
    if (candidate) {
      const close = isClosingFenceLine(candidate, open, allowPartialDoneAtEof, text.length);
      if (close) {
        return {
          open, contentStart, closeLineStart: lineStart, closed: true, blockEnd: close.end, gluedCloser: close.gluedCloser,
        };
      }
    }
    if (nextNl === -1) break;
    lineStart = nextNl + 1;
  }
  return {
    open, contentStart, closeLineStart: text.length, closed: false, blockEnd: text.length, gluedCloser: false,
  };
}

function isProtocolCloserLineAt(text: string, start: number, end: number): boolean {
  const prevNl = start > 0 ? text.lastIndexOf('\n', start - 1) : -1;
  const lineStart = prevNl === -1 ? 0 : prevNl + 1;
  const nextNl = text.indexOf('\n', end);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  return (
    PROTOCOL_CLOSER_LINE_PREFIX_RE.test(text.slice(lineStart, start)) &&
    PROTOCOL_CLOSER_LINE_SUFFIX_RE.test(text.slice(end, lineEnd))
  );
}

function isPureFencedMention(text: string, fence: ScannedFence, tagTokenLower: string): boolean {
  if (!fence.closed || fence.gluedCloser) return false;
  let interior = text.slice(fence.contentStart, fence.closeLineStart);
  if (fence.open.quoteDepth > 0) {
    interior = interior.split('\n').map(line => line.replace(/^(?:[ \t]*>)*/, '')).join('\n');
  }
  return asciiLower(interior.trim()) === tagTokenLower;
}

// ─── Inline Code Span Helpers ───────────────────────────────────────────────

function shouldRejectClosedInlineSpan(body: string, ticks: number): boolean {
  const openerRe = new RegExp(PARTIAL_WRAPPER_START_RE.source, 'gi');
  const lower = asciiLower(body);
  let match: RegExpExecArray | null;
  while ((match = openerRe.exec(body)) !== null) {
    const closeTag = `</${ asciiLower(match[1]) }>`;
    if (!lower.includes(closeTag, match.index + match[0].length)) {
      if (body.includes('\n')) return true;
      const prefix = body.slice(0, match.index);
      if (/[.!?]\s/.test(prefix) || (ticks === 1 && /^[ \t]/.test(prefix))) return true;
    }
  }
  return false;
}

function findInlineCodeClose(text: string, from: number, ticks: number): number {
  let j = from;
  while (j < text.length) {
    if (text[j] === '\n') {
      let k = j + 1;
      while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
      if (k < text.length && (text[k] === '\n' || (text[k] === '\r' && text[k + 1] === '\n'))) return -1;
      if (k < text.length && text[k] === '<') {
        const nextNl = text.indexOf('\n', k);
        if (LINE_PROTOCOL_WRAPPER_RE.test(text.slice(k, nextNl === -1 ? text.length : nextNl))) return -1;
      }
      j++;
      continue;
    }
    if (text[j] === '`') {
      let runEnd = j;
      while (runEnd < text.length && text[runEnd] === '`') runEnd++;
      if (runEnd - j === ticks) return shouldRejectClosedInlineSpan(text.slice(from, j), ticks) ? -1 : runEnd;
      j = runEnd;
      continue;
    }
    j++;
  }
  return -1;
}

function scanInlineSpan(text: string, start: number): { openEnd: number; ticks: number; closeEnd: number } {
  let openEnd = start;
  while (openEnd < text.length && text[openEnd] === '`') openEnd++;
  const ticks = openEnd - start;
  return { openEnd, ticks, closeEnd: findInlineCodeClose(text, openEnd, ticks) };
}

function hasCompleteProtocolWrapperInTail(tail: string): boolean {
  const lower = asciiLower(tail);
  for (const tag of PROTOCOL_WRAPPER_TAGS) {
    const openTag = `<${ tag }>`;
    const openIdx = lower.indexOf(openTag);
    if (openIdx !== -1 && lower.includes(`</${ tag }>`, openIdx + openTag.length)) return true;
  }
  return false;
}

function shouldMaskUnclosedStreamingInlineSpan(tail: string, ticks: number, suppressDoneClosePrefix: boolean): boolean {
  if ((ticks === 1 && /^[ \t]/.test(tail)) || hasCompleteProtocolWrapperInTail(tail)) return false;

  const candidateLower = asciiLower(ticks === 1 ? tail : tail.replace(/^[ \t`]+/, ''));
  // Invariant I6: inside unwrapFormattedDoneReply, hold back '</agent_done>' prefixes uniformly.
  if (suppressDoneClosePrefix && candidateLower.startsWith('<') && '</agent_done>'.startsWith(candidateLower)) {
    return false;
  }
  if (/^<[a-z_]*$/.test(candidateLower) && INLINE_STREAM_PROTOCOL_OPENERS.some(o => o.startsWith(candidateLower))) {
    return true;
  }
  if (/^<\/[a-z_]*$/.test(candidateLower) && INLINE_STREAM_INNER_CLOSING_OPENERS.some(o => o.startsWith(candidateLower))) {
    return true;
  }
  if (INLINE_STREAM_COMPLETE_TAG_RE.test(candidateLower)) return true;
  return ticks === 1
    ? INLINE_STREAM_CLOSING_INNER_SINGLE_RE.test(candidateLower)
    : INLINE_STREAM_CLOSING_INNER_MULTI_RE.test(candidateLower);
}

// ─── Unified Closer Lookahead (Parity Inversion + Hidden Scope) ─────────────

function hasProtocolCloserAfter(
  text: string,
  lower: string,
  tag: ProtocolWrapperTag,
  from: number,
  opts: CloserLookaheadOptions,
): boolean {
  const openTag = `<${ tag }>`;
  const closeTag = `</${ tag }>`;
  if (!lower.includes(closeTag, from)) return false;

  let openDepth = 0;
  let i = from;
  while (i < text.length) {
    if (i === 0 || text[i - 1] === '\n') {
      const fence = scanFenceFrom(text, i);
      if (fence) {
        const hasInfo = fence.open.trail.trim().length > 0;
        if (fence.closed) {
          const { hasClose, balanced } = isBalancedTagInside(lower.slice(fence.contentStart, fence.closeLineStart), openTag, closeTag);
          if (!hasClose || hasInfo || (opts.requireCloserLine ? isPureFencedMention(text, fence, closeTag) : balanced)) {
            i = fence.blockEnd;
            continue;
          }
          i = fence.contentStart;
          continue;
        }
        // Invariant I5/I6: during streaming never peek into an unclosed info-string fence.
        if (opts.requireCloserLine && opts.streaming && hasInfo) return false;
        i = fence.contentStart;
        continue;
      }
    }

    if (text[i] === '`' && !isEscapedAt(text, i)) {
      const span = scanInlineSpan(text, i);
      i = span.closeEnd !== -1 ? span.closeEnd : span.openEnd;
      continue;
    }

    if (text[i] === '<') {
      if (opts.trackOpenPairing && lower.startsWith(openTag, i)) {
        openDepth++;
        i += openTag.length;
        continue;
      }
      if (lower.startsWith(closeTag, i)) {
        const end = i + closeTag.length;
        if (!opts.requireCloserLine || isProtocolCloserLineAt(text, i, end)) {
          if (opts.trackOpenPairing && openDepth > 0) {
            openDepth--;
            i = end;
            continue;
          }
          return true;
        }
        i = end;
        continue;
      }
    }
    i++;
  }
  return false;
}

function findUnclosedWrapperWithCloserAfter(
  text: string,
  lower: string,
  bodyStart: number,
  bodyEnd: number,
  afterPos: number,
  opts: CloserLookaheadOptions,
  skipTag?: (tag: ProtocolWrapperTag) => boolean,
): number {
  const bodyLower = lower.slice(bodyStart, bodyEnd);
  if (!STRICT_WRAPPER_OPEN_RE.test(bodyLower)) return -1;

  const checked = new Set<string>();
  const re = new RegExp(`<(${ WRAPPER_TAG_ALT })>`, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(bodyLower)) !== null) {
    const tag = match[1] as ProtocolWrapperTag;
    if (checked.has(tag) || bodyLower.includes(`</${ tag }>`, match.index + match[0].length)) continue;
    checked.add(tag);
    if (skipTag?.(tag)) continue;
    if (hasProtocolCloserAfter(text, lower, tag, afterPos, opts)) {
      return bodyStart + match.index;
    }
  }
  return -1;
}

// ─── Primitive 2: Scoped Wrapper-Closer Finder ──────────────────────────────

function findHiddenWrapperCloseEnd(
  text: string,
  lower: string,
  tag: ProtocolWrapperTag,
  from: number,
  streaming: boolean,
): number {
  const openTag = `<${ tag }>`;
  const closeTag = `</${ tag }>`;
  if (!lower.includes(closeTag, from)) return -1;

  const unquotedOpts: CloserLookaheadOptions = { requireCloserLine: false, trackOpenPairing: false, streaming: false };
  let i = from;
  while (i < text.length) {
    if (i === 0 || text[i - 1] === '\n') {
      const fence = scanFenceFrom(text, i);
      if (fence) {
        if (fence.closed) {
          const { hasClose, balanced } = isBalancedTagInside(lower.slice(fence.contentStart, fence.closeLineStart), openTag, closeTag);
          // Invariant I3: skip closed fence only if balanced or another unquoted </TAG> follows.
          if (!hasClose || balanced || hasProtocolCloserAfter(text, lower, tag, fence.blockEnd, unquotedOpts)) {
            i = fence.blockEnd;
            continue;
          }
        }
        // Invariant I3: never let an unclosed or parity-inverted fence hide </TAG>.
        i = fence.contentStart;
        continue;
      }
    }

    if (text[i] === '`' && !isEscapedAt(text, i)) {
      const span = scanInlineSpan(text, i);
      if (span.closeEnd !== -1) {
        const { hasClose, balanced } = isBalancedTagInside(lower.slice(span.openEnd, span.closeEnd - span.ticks), openTag, closeTag);
        if (!hasClose || streaming || balanced || hasProtocolCloserAfter(text, lower, tag, span.closeEnd, unquotedOpts)) {
          i = span.closeEnd;
          continue;
        }
      }
      i = span.openEnd;
      continue;
    }

    if (text[i] === '<' && lower.startsWith(closeTag, i)) return i + closeTag.length;
    i++;
  }
  return -1;
}

function findFenceParityInversionOpener(text: string, lower: string, fence: ScannedFence, streaming: boolean): number {
  return findUnclosedWrapperWithCloserAfter(
    text,
    lower,
    fence.contentStart,
    fence.closeLineStart,
    fence.blockEnd,
    { requireCloserLine: true, trackOpenPairing: true, streaming },
    tag => isPureFencedMention(text, fence, `<${ tag }>`),
  );
}

function isBrokenInlineSpanSwallowingWrapper(
  text: string,
  lower: string,
  spanStart: number,
  openEnd: number,
  closeEnd: number,
  ticks: number,
  streaming: boolean,
): boolean {
  if (PURE_INLINE_TAG_MENTION_RE.test(text.slice(spanStart, closeEnd))) return false;
  return findUnclosedWrapperWithCloserAfter(
    text,
    lower,
    openEnd,
    closeEnd - ticks,
    closeEnd,
    { requireCloserLine: false, trackOpenPairing: true, streaming },
  ) !== -1;
}

function findOpenFenceStreamingHoldback(text: string, lower: string, contentStart: number): number | null {
  const openAtRe = new RegExp(`<(?:${ WRAPPER_TAG_ALT })>`, 'y');
  let k = contentStart;
  while (k < text.length) {
    if (k === 0 || text[k - 1] === '\n') {
      const nested = scanFenceFrom(text, k);
      if (nested && nested.closed && findFenceParityInversionOpener(text, lower, nested, true) === -1) {
        k = nested.blockEnd;
        continue;
      }
    }
    if (text[k] === '<') {
      openAtRe.lastIndex = k;
      if (openAtRe.exec(lower)) return k;
      if (text.length - k <= MAX_WRAPPER_OPENER_LEN) {
        const tail = lower.slice(k);
        if (!/\s/.test(tail) && WRAPPER_OPENERS.some(opener => opener.startsWith(tail))) return k;
      }
    }
    k++;
  }
  return null;
}

function scanLeadingDoneTail(tail: string, streaming: boolean): LeadingDoneScanResult {
  const lower = asciiLower(tail);
  const forbiddenAtRe = new RegExp(DONE_FORBIDDEN_TAG_SRC, 'y');
  const citationsAtRe = /<citations\b/y;
  const a2aAtRe = new RegExp(A2A_MARKER_RE.source, 'y');

  let proseEnd = -1;
  let hasForbiddenTag = false;
  const closedAt = (idx: number): LeadingDoneScanResult => ({
    closeStart: idx, closeEnd: idx + 13, bodyEnd: idx, proseEnd, hasForbiddenTag,
  });
  const openAt = (bodyEnd: number): LeadingDoneScanResult => ({
    closeStart: -1, closeEnd: -1, bodyEnd, proseEnd, hasForbiddenTag,
  });

  let i = 0;
  while (i < tail.length) {
    if (i === 0 || tail[i - 1] === '\n') {
      const fence = scanFenceFrom(tail, i, streaming);
      if (fence) {
        if (fence.closed) {
          const bodyLower = lower.slice(fence.contentStart, fence.closeLineStart);
          const { hasClose, balanced } = isBalancedTagInside(bodyLower, '<agent_done>', '</agent_done>');
          if (hasClose && !balanced && !isPureFencedMention(tail, fence, '</agent_done>')) {
            const absClose = fence.contentStart + bodyLower.indexOf('</agent_done>');
            if (
              isProtocolCloserLineAt(tail, absClose, absClose + 13) &&
              !hasProtocolCloserAfter(tail, lower, 'agent_done', fence.blockEnd, {
                requireCloserLine: false, trackOpenPairing: false, streaming: false,
              })
            ) {
              return closedAt(absClose);
            }
          }
          i = fence.blockEnd;
          continue;
        }

        // Invariant I4: isolate unclosed fences inside leading <AGENT_DONE>.
        if (!streaming) {
          const closeIdx = lower.indexOf('</agent_done>', fence.contentStart);
          return closeIdx !== -1 ? closedAt(closeIdx) : openAt(tail.length);
        }

        const holdbackPos = findOpenFenceStreamingHoldback(tail, lower, fence.contentStart);
        const closeIdx = lower.indexOf('</agent_done>', fence.contentStart);
        if (closeIdx !== -1 && closeIdx < (holdbackPos ?? tail.length)) {
          return isProtocolCloserLineAt(tail, closeIdx, closeIdx + 13) ? closedAt(closeIdx) : openAt(closeIdx);
        }
        if (holdbackPos !== null) return openAt(holdbackPos);
        const lastLt = tail.lastIndexOf('<');
        return openAt(lastLt >= fence.contentStart && '</agent_done>'.startsWith(lower.slice(lastLt)) ? lastLt : tail.length);
      }
    }

    if (tail[i] === '`' && !isEscapedAt(tail, i)) {
      const span = scanInlineSpan(tail, i);
      if (span.closeEnd !== -1) {
        i = span.closeEnd;
        continue;
      }
      if (streaming && !tail.includes('\n', span.openEnd) && shouldMaskUnclosedStreamingInlineSpan(tail.slice(span.openEnd), span.ticks, true)) {
        return openAt(tail.length);
      }
      i = span.openEnd;
      continue;
    }

    if (tail[i] === '<') {
      if (lower.startsWith('</agent_done>', i)) return closedAt(i);
      if (proseEnd === -1) {
        citationsAtRe.lastIndex = i;
        if (citationsAtRe.exec(lower)) proseEnd = i;
      }
      if (!hasForbiddenTag) {
        forbiddenAtRe.lastIndex = i;
        if (forbiddenAtRe.exec(lower)) hasForbiddenTag = true;
      }
      if (streaming && tail.length - i < 13 && '</agent_done>'.startsWith(lower.slice(i))) {
        return openAt(i);
      }
      i++;
      continue;
    }

    if (tail[i] === '⟦') {
      a2aAtRe.lastIndex = i;
      if (a2aAtRe.exec(tail)) {
        i = a2aAtRe.lastIndex;
        continue;
      }
    }
    i++;
  }

  return openAt(tail.length);
}

// ─── Primitive 3: Single-Pass Outer Scanner ─────────────────────────────────

function findEarliestUnclosedFenceWrapper(text: string, lower: string, contentStart: number): number {
  const openAtRe = new RegExp(`<(${ WRAPPER_TAG_ALT })>`, 'y');
  let k = contentStart;
  while (k < text.length) {
    if (k === 0 || text[k - 1] === '\n') {
      const nested = scanFenceFrom(text, k);
      if (nested && nested.closed && findFenceParityInversionOpener(text, lower, nested, false) === -1) {
        k = nested.blockEnd;
        continue;
      }
    }
    if (text[k] === '`' && !isEscapedAt(text, k)) {
      const span = scanInlineSpan(text, k);
      const valid = span.closeEnd !== -1 && !isBrokenInlineSpanSwallowingWrapper(text, lower, k, span.openEnd, span.closeEnd, span.ticks, false);
      k = valid ? span.closeEnd : span.openEnd;
      continue;
    }
    if (text[k] === '<') {
      openAtRe.lastIndex = k;
      const match = openAtRe.exec(lower);
      if (match && findHiddenWrapperCloseEnd(text, lower, match[1] as ProtocolWrapperTag, k + match[0].length, false) !== -1) {
        return k;
      }
    }
    k++;
  }
  return -1;
}

function scanOuter(text: string, streaming: boolean, convertA2a: boolean): ScanOuterResult {
  const lower = asciiLower(text);
  const openAtRe = new RegExp(`<(${ WRAPPER_TAG_ALT })>`, 'y');
  const partialAtRe = new RegExp(`<(?:${ WRAPPER_TAG_ALT })\\b`, 'y');
  const innerAtRe = new RegExp(`</?(?:${ INNER_TAG_ALT })>`, 'y');
  const a2aAtRe = new RegExp(A2A_MARKER_RE.source, 'y');

  let out = '';
  let emitStart = 0;
  let changed = false;
  let hasOverheard = false;
  const truncateAt = (pos: number) => {
    out += text.slice(emitStart, pos);
    emitStart = text.length;
    changed = true;
  };

  let i = 0;
  while (i < text.length) {
    if (i === 0 || text[i - 1] === '\n') {
      const fence = scanFenceFrom(text, i);
      if (fence) {
        if (fence.closed) {
          const parityOpener = findFenceParityInversionOpener(text, lower, fence, streaming);
          i = parityOpener !== -1 ? parityOpener : fence.blockEnd;
          continue;
        }
        if (streaming) {
          const holdbackPos = findOpenFenceStreamingHoldback(text, lower, fence.contentStart);
          if (holdbackPos !== null) truncateAt(holdbackPos);
          break;
        }
        const wrapperStart = findEarliestUnclosedFenceWrapper(text, lower, fence.contentStart);
        if (wrapperStart !== -1) {
          i = wrapperStart;
          continue;
        }
        break;
      }
    }

    if (text[i] === '`' && !isEscapedAt(text, i)) {
      const span = scanInlineSpan(text, i);
      if (span.closeEnd !== -1) {
        i = isBrokenInlineSpanSwallowingWrapper(text, lower, i, span.openEnd, span.closeEnd, span.ticks, streaming)
          ? span.openEnd
          : span.closeEnd;
        continue;
      }
      if (streaming && !text.includes('\n', span.openEnd) && shouldMaskUnclosedStreamingInlineSpan(text.slice(span.openEnd), span.ticks, false)) {
        break;
      }
      i = span.openEnd;
      continue;
    }

    if (text[i] === '<') {
      openAtRe.lastIndex = i;
      const openMatch = openAtRe.exec(lower);
      if (openMatch) {
        const tag = openMatch[1] as ProtocolWrapperTag;
        const openEnd = i + openMatch[0].length;
        const closeEnd = findHiddenWrapperCloseEnd(text, lower, tag, openEnd, streaming);
        if (closeEnd !== -1) {
          out += text.slice(emitStart, i);
          changed = true;
          if (tag === 'overheard') {
            hasOverheard = true;
          } else if (!hasOverheard) {
            const closeStart = closeEnd - (tag.length + 3);
            const ovIdx = lower.indexOf('<overheard>', openEnd);
            if (ovIdx !== -1 && ovIdx < closeStart && scanOuter(text.slice(openEnd, closeStart), false, false).hasOverheard) {
              hasOverheard = true;
            }
          }
          emitStart = closeEnd;
          i = closeEnd;
          continue;
        }
        if (streaming) {
          truncateAt(i);
          break;
        }
        i++;
        continue;
      }

      if (streaming) {
        partialAtRe.lastIndex = i;
        if (partialAtRe.exec(lower)) {
          truncateAt(i);
          break;
        }
      }

      innerAtRe.lastIndex = i;
      const innerMatch = innerAtRe.exec(lower);
      if (innerMatch) {
        out += text.slice(emitStart, i);
        changed = true;
        emitStart = i + innerMatch[0].length;
        i = emitStart;
        continue;
      }

      if (streaming && text.length - i <= MAX_WRAPPER_OPENER_LEN) {
        const tail = lower.slice(i);
        if (!/\s/.test(tail) && WRAPPER_OPENERS.some(opener => opener.startsWith(tail))) {
          truncateAt(i);
          break;
        }
      }
      i++;
      continue;
    }

    if (text[i] === '⟦') {
      a2aAtRe.lastIndex = i;
      const a2aMatch = a2aAtRe.exec(text);
      if (a2aMatch) {
        const markerEnd = i + a2aMatch[0].length;
        if (convertA2a) {
          out += text.slice(emitStart, i) + a2aMarkersToText(a2aMatch[0]);
          changed = true;
          emitStart = markerEnd;
        }
        i = markerEnd;
        continue;
      }
    }

    i++;
  }

  if (emitStart === 0 && out === '') return { text, changed, hasOverheard };
  if (emitStart < text.length) out += text.slice(emitStart);
  return { text: out, changed, hasOverheard };
}

// ─── Primitive 4: Thin Public Facade ────────────────────────────────────────

/** Replace UI-only durable A2A card payloads with readable conversation text. */
export function a2aMarkersToText(text: string | null | undefined): string {
  if (!text) return '';
  return text.replace(A2A_MARKER_RE, (marker, encoded: string) => {
    try {
      const json = Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      const card = JSON.parse(json);
      const destination = `${ card.to || 'agent' }${ card.targetId ? `#${ card.targetId }` : '' }`;
      return `[a2a → ${ destination }: ${ String(card.body || '') }]`;
    } catch { return marker }
  });
}

/**
 * Some replies put the whole formatted answer inside a leading completion
 * wrapper. Keep that answer on display, not conventional trailing completion
 * metadata or short status-only wrappers. The strict control parser is unchanged.
 */
export function unwrapFormattedDoneReply(text: string, streaming = false): string | null {
  const leading = /^\s*<AGENT_DONE>/i.exec(text);
  if (!leading) return null;
  const tail = text.slice(leading[0].length);
  const scanned = scanLeadingDoneTail(tail, streaming);
  if ((!streaming && scanned.closeStart === -1) || scanned.hasForbiddenTag) return null;

  const rawBody = tail.slice(0, scanned.bodyEnd);
  // The prompt requests this footer as control metadata, not reply text.
  const body = rawBody.replace(/^[\t ]*Needs user input:[^\r\n]*(?:\r?\n|$)/gim, '');
  const rawProse = scanned.proseEnd !== -1 && scanned.proseEnd < scanned.bodyEnd
    ? tail.slice(0, scanned.proseEnd)
    : rawBody;
  const prose = rawProse.replace(/^[\t ]*Needs user input:[^\r\n]*(?:\r?\n|$)/gim, '').trim();

  if (!/\r?\n[\t ]*\r?\n/.test(prose) || !/\*\*[^*\r\n]+\*\*/.test(prose) || !/`[^`\r\n]+`/.test(prose)) {
    return null;
  }
  return scanned.closeStart === -1 ? body : body + tail.slice(scanned.closeEnd);
}

/** Strip protocol wrappers for durable UI history without flattening A2A cards. */
export function stripProtocolTagsForUi(text: string | null | undefined): string {
  if (!text) return '';
  const formattedReply = unwrapFormattedDoneReply(text, false);
  const result = scanOuter(formattedReply ?? text, false, false);
  return formattedReply !== null || result.changed ? result.text.trim() : result.text;
}

/**
 * Strip all agent-protocol XML tags from a string without altering producer
 * whitespace. If the input is falsy, returns ''.
 */
export function stripProtocolTags(text: string | null | undefined): string {
  if (!text) return '';
  return scanOuter(text, false, true).text;
}

/**
 * Streaming-aware strip. Runs the same pair-removal as `stripProtocolTags`
 * and additionally truncates the buffer at the first opening protocol tag,
 * even if its closing tag hasn't arrived yet.
 */
export function stripProtocolTagsStreaming(text: string | null | undefined): string {
  if (!text) return '';
  return scanOuter(unwrapFormattedDoneReply(text, true) ?? text, true, false).text.trim();
}

/** True when a model response deliberately represents an overheard, silent turn. */
export function isOverheardProtocolTurn(text: string | null | undefined): boolean {
  if (!text) return false;
  return scanOuter(text, false, false).hasOverheard;
}
