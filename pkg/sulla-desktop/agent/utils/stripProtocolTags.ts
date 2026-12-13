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
const GLUED_CLOSER_TRAIL_RE = new RegExp(`^[ \\t]*</(?:${ INLINE_STREAM_TAG_ALT })>`, 'i');
const GLUED_FENCE_CLOSER_PREFIX_RE = new RegExp(
  `^(?:[ \\t]*>)*[ \\t]*(?:\`{3,}|~{3,})[ \\t]*(?:</?(?:${ INLINE_STREAM_TAG_ALT })>[ \\t]*)*$`, 'i',
);
const PROTOCOL_CLOSER_LINE_PREFIX_RE = new RegExp(
  `^(?:(?:[ \\t]*>)*[ \\t]*(?:\`{3,}|~{3,}))?[ \\t]*(?:</?(?:${ INLINE_STREAM_TAG_ALT })>[ \\t]*)*$`, 'i',
);
const PROTOCOL_CLOSER_LINE_SUFFIX_RE = new RegExp(`^[ \\t]*(?:\\r?$|</?(?:${ INLINE_STREAM_TAG_ALT })>)`, 'i');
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

interface ClosingCandidate {
  lineStart:   number;
  fenceLen:    number;
  end:         number;
  gluedCloser: boolean;
}

interface PartialEofCandidate extends ClosingCandidate {
  quoteDepth: number;
  fenceChar:  FenceChar;
}

interface ClosingBucket {
  candidates: ClosingCandidate[];
  segSize:    number;
  segMax:     Int32Array;
}

interface FenceIndex {
  fenceLineByStart:    Map<number, ParsedFenceLine>;
  buckets:             Map<string, ClosingBucket>;
  infoOpenerBuckets:   Map<string, ClosingBucket>;
  partialEofCandidate: PartialEofCandidate | null;
}

interface CloserLookaheadOptions {
  requireCloserLine:            boolean;
  trackOpenPairing:             boolean;
  streaming:                    boolean;
  allowTrailingTextOnCloser?:   boolean;
  allowTrailingInUnclosedChar?: FenceChar;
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

const EMPTY_POSITIONS: number[] = [];

function collectPositions(lower: string, needle: string): number[] {
  let idx = lower.indexOf(needle);
  if (idx === -1) return EMPTY_POSITIONS;
  const positions: number[] = [];
  const step = needle.length;
  while (idx !== -1) {
    positions.push(idx);
    idx = lower.indexOf(needle, idx + step);
  }
  return positions;
}

function firstPosInRange(positions: number[], start: number, endExclusive: number): number {
  if (positions.length === 0 || start >= endExclusive) return -1;
  let lo = 0;
  let hi = positions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (positions[mid] < start) lo = mid + 1;
    else hi = mid;
  }
  return lo < positions.length && positions[lo] < endExclusive ? positions[lo] : -1;
}

function lastPosInRange(positions: number[], start: number, endExclusive: number): number {
  if (positions.length === 0 || start >= endExclusive) return -1;
  let lo = 0;
  let hi = positions.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (positions[mid] < endExclusive) lo = mid + 1;
    else hi = mid;
  }
  const idx = lo - 1;
  return idx >= 0 && positions[idx] >= start ? positions[idx] : -1;
}

function isBalancedTagInsideRange(
  ctx: ScanContext,
  start: number,
  end: number,
  tag: ProtocolWrapperTag,
): { hasClose: boolean; balanced: boolean } {
  if (start >= end) return { hasClose: false, balanced: false };
  const closeLimit = end - (tag.length + 3) + 1;
  const firstClose = firstPosInRange(ctx.getTagClosePositions(tag), start, closeLimit);
  if (firstClose === -1) return { hasClose: false, balanced: false };
  const firstOpen = firstPosInRange(ctx.getTagOpenPositions(tag), start, firstClose);
  return { hasClose: true, balanced: firstOpen !== -1 };
}

function findGluedCloserEnd(text: string, lower: string, pos: number, closeTag: string): number {
  let p = pos;
  const innerCloseAtRe = new RegExp(`</(?:${ INNER_TAG_ALT })>`, 'y');
  while (p < text.length) {
    while (p < text.length && (text[p] === ' ' || text[p] === '\t')) p++;
    if (lower.startsWith(closeTag, p)) return p + closeTag.length;
    innerCloseAtRe.lastIndex = p;
    const innerMatch = innerCloseAtRe.exec(lower);
    if (innerMatch) {
      p += innerMatch[0].length;
      continue;
    }
    return -1;
  }
  return -1;
}

function buildClosingBucket(candidates: ClosingCandidate[]): ClosingBucket {
  const k = candidates.length;
  if (k <= 16) {
    return { candidates, segSize: 0, segMax: new Int32Array(0) };
  }
  let segSize = 1;
  while (segSize < k) segSize <<= 1;
  const segMax = new Int32Array(segSize * 2);
  for (let i = 0; i < k; i++) segMax[segSize + i] = candidates[i].fenceLen;
  for (let i = segSize - 1; i >= 1; i--) {
    const left = segMax[i << 1];
    const right = segMax[(i << 1) | 1];
    segMax[i] = left >= right ? left : right;
  }
  return { candidates, segSize, segMax };
}

function lowerBoundLineStart(candidates: ClosingCandidate[], afterLineEnd: number): number {
  let lo = 0;
  let hi = candidates.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (candidates[mid].lineStart <= afterLineEnd) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findFirstAtLeast(bucket: ClosingBucket, lo: number, minLen: number): ClosingCandidate | null {
  const { candidates, segSize, segMax } = bucket;
  const k = candidates.length;
  if (lo >= k) return null;
  if (k <= 16) {
    for (let idx = lo; idx < k; idx++) {
      if (candidates[idx].fenceLen >= minLen) return candidates[idx];
    }
    return null;
  }

  let node = segSize + lo;
  while (true) {
    if (segMax[node] >= minLen) break;
    if ((node & (node + 1)) === 0) return null;
    while ((node & 1) === 1) node >>= 1;
    node += 1;
  }
  while (node < segSize) {
    const left = node << 1;
    node = segMax[left] >= minLen ? left : left | 1;
  }
  const idx = node - segSize;
  return idx < k ? candidates[idx] : null;
}

/** Per-invocation scan cache: lazily indexed fences, tag bounds, and memo tables (zero module state). */
class ScanContext {
  readonly text:             string;
  readonly lower:            string;
  readonly hasAnyFenceToken: boolean;

  private fenceIndex: FenceIndex | null = null;
  private readonly fenceCache = new Map<number, ScannedFence | null>();
  private readonly fenceCachePartial = new Map<number, ScannedFence | null>();
  private readonly tagOpenPositions = new Map<ProtocolWrapperTag, number[]>();
  private readonly tagClosePositions = new Map<ProtocolWrapperTag, number[]>();
  private readonly closerLookaheadMemo = new Map<string, Map<number, boolean>>();
  private readonly hiddenCloseMemo = new Map<string, Map<number, number>>();
  private readonly parityOpenerMemo = new Map<string, number>();

  constructor(text: string) {
    this.text = text;
    this.lower = asciiLower(text);
    this.hasAnyFenceToken = text.includes('```') || text.includes('~~~');
  }

  getTagOpenPositions(tag: ProtocolWrapperTag): number[] {
    let positions = this.tagOpenPositions.get(tag);
    if (!positions) {
      positions = collectPositions(this.lower, `<${ tag }>`);
      this.tagOpenPositions.set(tag, positions);
    }
    return positions;
  }

  getTagClosePositions(tag: ProtocolWrapperTag): number[] {
    let positions = this.tagClosePositions.get(tag);
    if (!positions) {
      positions = collectPositions(this.lower, `</${ tag }>`);
      this.tagClosePositions.set(tag, positions);
    }
    return positions;
  }

  getLastCloseIdx(tag: ProtocolWrapperTag): number {
    const positions = this.getTagClosePositions(tag);
    return positions.length > 0 ? positions[positions.length - 1] : -1;
  }

  getCloserLookaheadMemo(tag: ProtocolWrapperTag, opts: CloserLookaheadOptions): Map<number, boolean> {
    const key = `${ tag }:${ opts.requireCloserLine ? 1 : 0 }:${ opts.trackOpenPairing ? 1 : 0 }:${ opts.streaming ? 1 : 0 }:${ opts.allowTrailingTextOnCloser ? 1 : 0 }:${ opts.allowTrailingInUnclosedChar ?? '' }`;
    let memo = this.closerLookaheadMemo.get(key);
    if (!memo) {
      memo = new Map<number, boolean>();
      this.closerLookaheadMemo.set(key, memo);
    }
    return memo;
  }

  getHiddenCloseMemo(tag: ProtocolWrapperTag, streaming: boolean): Map<number, number> {
    const key = `${ tag }:${ streaming ? 1 : 0 }`;
    let memo = this.hiddenCloseMemo.get(key);
    if (!memo) {
      memo = new Map<number, number>();
      this.hiddenCloseMemo.set(key, memo);
    }
    return memo;
  }

  getParityOpenerCached(lineStart: number, streaming: boolean): number | undefined {
    return this.parityOpenerMemo.get(`${ lineStart }:${ streaming ? 1 : 0 }`);
  }

  setParityOpenerCached(lineStart: number, streaming: boolean, result: number): void {
    this.parityOpenerMemo.set(`${ lineStart }:${ streaming ? 1 : 0 }`, result);
  }

  getFenceCache(allowPartialDoneAtEof: boolean): Map<number, ScannedFence | null> {
    return allowPartialDoneAtEof ? this.fenceCachePartial : this.fenceCache;
  }

  getFenceIndex(): FenceIndex {
    if (this.fenceIndex !== null) return this.fenceIndex;
    const text = this.text;
    const textLen = text.length;
    const fenceLineByStart = new Map<number, ParsedFenceLine>();
    const rawBuckets = new Map<string, ClosingCandidate[]>();
    const rawInfoBuckets = new Map<string, ClosingCandidate[]>();
    let partialEofCandidate: PartialEofCandidate | null = null;

    let lineStart = 0;
    while (lineStart < textLen) {
      const nextNl = text.indexOf('\n', lineStart);
      const lineEnd = nextNl === -1 ? textLen : nextNl;
      const parsed = parseFenceLine(text, lineStart, lineEnd);
      if (parsed) {
        fenceLineByStart.set(lineStart, parsed);
        const key = `${ parsed.quoteDepth }:${ parsed.fenceChar }`;
        if (/^[ \t]*$/.test(parsed.trail)) {
          let list = rawBuckets.get(key);
          if (!list) {
            list = [];
            rawBuckets.set(key, list);
          }
          list.push({ lineStart, fenceLen: parsed.fenceLen, end: parsed.lineEnd, gluedCloser: false });
        } else if (GLUED_CLOSER_TRAIL_RE.test(parsed.trail)) {
          let list = rawBuckets.get(key);
          if (!list) {
            list = [];
            rawBuckets.set(key, list);
          }
          list.push({ lineStart, fenceLen: parsed.fenceLen, end: parsed.fenceEnd, gluedCloser: true });
        } else {
          if (isValidFenceOpener(parsed)) {
            let infoList = rawInfoBuckets.get(key);
            if (!infoList) {
              infoList = [];
              rawInfoBuckets.set(key, infoList);
            }
            infoList.push({ lineStart, fenceLen: parsed.fenceLen, end: parsed.lineEnd, gluedCloser: false });
          }
          if (lineEnd === textLen) {
            const trimmed = parsed.trail.replace(/^[ \t]+/, '');
            if (trimmed.startsWith('<') && '</agent_done>'.startsWith(asciiLower(trimmed))) {
              partialEofCandidate = {
                lineStart,
                quoteDepth:  parsed.quoteDepth,
                fenceChar:   parsed.fenceChar,
                fenceLen:    parsed.fenceLen,
                end:         parsed.fenceEnd,
                gluedCloser: true,
              };
            }
          }
        }
      }
      if (nextNl === -1) break;
      lineStart = nextNl + 1;
    }

    const buckets = new Map<string, ClosingBucket>();
    for (const [key, candidates] of rawBuckets) {
      buckets.set(key, buildClosingBucket(candidates));
    }
    const infoOpenerBuckets = new Map<string, ClosingBucket>();
    for (const [key, candidates] of rawInfoBuckets) {
      infoOpenerBuckets.set(key, buildClosingBucket(candidates));
    }

    this.fenceIndex = { fenceLineByStart, buckets, infoOpenerBuckets, partialEofCandidate };
    return this.fenceIndex;
  }
}

// ─── Primitive 1: Protocol-Aware Fence Line Classifier ──────────────────────

function parseFenceLine(text: string, lineStart: number, lineEnd: number): ParsedFenceLine | null {
  const contentEnd = lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
  let pos = lineStart;
  let quoteDepth = 0;
  while (pos < contentEnd) {
    while (pos < contentEnd) {
      const c = text.charCodeAt(pos);
      if (c === 32 || c === 9) pos++;
      else break;
    }
    if (pos < contentEnd && text.charCodeAt(pos) === 62) {
      quoteDepth++;
      pos++;
      continue;
    }
    break;
  }
  if (pos >= contentEnd) return null;
  const chCode = text.charCodeAt(pos);
  if (chCode !== 96 && chCode !== 126) return null;

  let fenceEnd = pos;
  while (fenceEnd < contentEnd && text.charCodeAt(fenceEnd) === chCode) fenceEnd++;
  const fenceLen = fenceEnd - pos;
  if (fenceLen < 3) return null;

  return {
    lineStart,
    lineEnd,
    quoteDepth,
    fenceChar: chCode === 96 ? '`' : '~',
    fenceLen,
    fenceEnd,
    trail:     text.slice(fenceEnd, contentEnd),
  };
}

function isValidFenceOpener(line: ParsedFenceLine): boolean {
  // CommonMark backtick info-string rule + Invariants I1 & I2.
  if (line.fenceChar === '`' && line.trail.includes('`')) return false;
  if (GLUED_CLOSER_TRAIL_RE.test(line.trail)) return false;
  if (STRICT_WRAPPER_OPEN_RE.test(line.trail)) return false;
  return true;
}

function scanFenceFrom(ctx: ScanContext, start: number, allowPartialDoneAtEof = false): ScannedFence | null {
  const { text } = ctx;
  if ((start > 0 && text.charCodeAt(start - 1) !== 10) || !ctx.hasAnyFenceToken) return null;

  const cache = ctx.getFenceCache(allowPartialDoneAtEof);
  const cached = cache.get(start);
  if (cached !== undefined) return cached;

  const index = ctx.getFenceIndex();
  const open = index.fenceLineByStart.get(start);
  if (!open || !isValidFenceOpener(open)) {
    cache.set(start, null);
    return null;
  }
  if (open.lineEnd === text.length) {
    const eofFence: ScannedFence = {
      open, contentStart: text.length, closeLineStart: text.length, closed: false, blockEnd: text.length, gluedCloser: false,
    };
    cache.set(start, eofFence);
    return eofFence;
  }

  const contentStart = open.lineEnd + 1;
  const bucket = index.buckets.get(`${ open.quoteDepth }:${ open.fenceChar }`);
  let match: ClosingCandidate | null = null;
  if (bucket) {
    const lo = lowerBoundLineStart(bucket.candidates, open.lineEnd);
    if (lo < bucket.candidates.length) {
      match = findFirstAtLeast(bucket, lo, open.fenceLen);
    }
  }
  if (!match && allowPartialDoneAtEof && index.partialEofCandidate) {
    const p = index.partialEofCandidate;
    if (p.lineStart > open.lineEnd && p.quoteDepth === open.quoteDepth && p.fenceChar === open.fenceChar && p.fenceLen >= open.fenceLen) {
      match = p;
    }
  }

  const scanned: ScannedFence = match
    ? { open, contentStart, closeLineStart: match.lineStart, closed: true, blockEnd: match.end, gluedCloser: match.gluedCloser }
    : { open, contentStart, closeLineStart: text.length, closed: false, blockEnd: text.length, gluedCloser: false };
  cache.set(start, scanned);
  return scanned;
}

function isProtocolCloserLineAt(text: string, start: number, end: number, allowTrailingText = false): boolean {
  const prevNl = start > 0 ? text.lastIndexOf('\n', start - 1) : -1;
  const lineStart = prevNl === -1 ? 0 : prevNl + 1;
  const prefix = text.slice(lineStart, start);
  if (GLUED_FENCE_CLOSER_PREFIX_RE.test(prefix)) return true;
  if (!PROTOCOL_CLOSER_LINE_PREFIX_RE.test(prefix)) return false;
  if (allowTrailingText) return true;
  const nextNl = text.indexOf('\n', end);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  return PROTOCOL_CLOSER_LINE_SUFFIX_RE.test(text.slice(end, lineEnd));
}

function hasNestedInfoFenceOpenerInRange(ctx: ScanContext, fence: ScannedFence, afterPos: number): boolean {
  const bucket = ctx.getFenceIndex().infoOpenerBuckets.get(`${ fence.open.quoteDepth }:${ fence.open.fenceChar }`);
  if (!bucket) return false;
  const lo = lowerBoundLineStart(bucket.candidates, afterPos);
  if (lo >= bucket.candidates.length) return false;
  const match = findFirstAtLeast(bucket, lo, fence.open.fenceLen);
  return match !== null && match.lineStart < fence.closeLineStart;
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
  ctx: ScanContext,
  tag: ProtocolWrapperTag,
  from: number,
  opts: CloserLookaheadOptions,
): boolean {
  const lastCloseIdx = ctx.getLastCloseIdx(tag);
  if (lastCloseIdx === -1 || from > lastCloseIdx) return false;

  const memo = ctx.getCloserLookaheadMemo(tag, opts);
  const cached = memo.get(from);
  if (cached !== undefined) return cached;

  const { text, lower } = ctx;
  const openTag = `<${ tag }>`;
  const closeTag = `</${ tag }>`;
  const zeroDepthPoints: number[] = [];
  const nonZeroNoCloserPoints: number[] = [];
  let sawAnyCloser = false;

  const finish = (result: boolean): boolean => {
    for (let z = 0; z < zeroDepthPoints.length; z++) memo.set(zeroDepthPoints[z], result);
    if (!result && !sawAnyCloser) {
      for (let z = 0; z < nonZeroNoCloserPoints.length; z++) memo.set(nonZeroNoCloserPoints[z], false);
    }
    return result;
  };

  let openDepth = 0;
  let i = from;
  let recordNext = true;
  while (i <= lastCloseIdx) {
    const chCode = text.charCodeAt(i);
    const isLineStart = i === 0 || text.charCodeAt(i - 1) === 10;
    const hit = memo.get(i);
    if (hit !== undefined && (openDepth === 0 || !hit)) {
      return finish(hit);
    }
    if (recordNext || isLineStart || chCode === 60 || chCode === 96) {
      if (openDepth === 0) {
        zeroDepthPoints.push(i);
      } else if (!sawAnyCloser) {
        nonZeroNoCloserPoints.push(i);
      }
      recordNext = false;
    }

    if (isLineStart) {
      const fence = scanFenceFrom(ctx, i);
      if (fence) {
        const hasInfo = fence.open.trail.trim().length > 0;
        if (fence.closed) {
          const { hasClose, balanced } = isBalancedTagInsideRange(
            ctx, fence.contentStart, fence.closeLineStart, tag,
          );
          if (!hasClose || hasInfo || (opts.requireCloserLine ? isPureFencedMention(text, fence, closeTag) : balanced)) {
            if (fence.gluedCloser) {
              const gluedEnd = findGluedCloserEnd(text, lower, fence.blockEnd, closeTag);
              if (gluedEnd !== -1) {
                sawAnyCloser = true;
                if (opts.trackOpenPairing && openDepth > 0) {
                  openDepth--;
                  i = gluedEnd;
                  recordNext = true;
                  continue;
                }
                return finish(true);
              }
            }
            i = fence.blockEnd;
            recordNext = true;
            continue;
          }
          i = fence.contentStart;
          recordNext = true;
          continue;
        }
        // Invariant I5/I6: during streaming never peek into an unclosed info-string fence.
        if (opts.requireCloserLine && opts.streaming && hasInfo) return finish(false);
        if (
          opts.requireCloserLine &&
          !opts.allowTrailingTextOnCloser &&
          opts.allowTrailingInUnclosedChar === fence.open.fenceChar &&
          openDepth === 0
        ) {
          return finish(hasProtocolCloserAfter(ctx, tag, fence.contentStart, {
            requireCloserLine:         true,
            trackOpenPairing:          opts.trackOpenPairing,
            streaming:                 opts.streaming,
            allowTrailingTextOnCloser: true,
          }));
        }
        i = fence.contentStart;
        recordNext = true;
        continue;
      }
    }

    if (chCode === 96 && !isEscapedAt(text, i)) {
      const span = scanInlineSpan(text, i);
      i = span.closeEnd !== -1 ? span.closeEnd : span.openEnd;
      recordNext = true;
      continue;
    }

    if (chCode === 60) {
      if (opts.trackOpenPairing && lower.startsWith(openTag, i)) {
        openDepth++;
        i += openTag.length;
        recordNext = true;
        continue;
      }
      if (lower.startsWith(closeTag, i)) {
        const end = i + closeTag.length;
        if (!opts.requireCloserLine || isProtocolCloserLineAt(text, i, end, Boolean(opts.allowTrailingTextOnCloser))) {
          sawAnyCloser = true;
          if (opts.trackOpenPairing && openDepth > 0) {
            openDepth--;
            i = end;
            recordNext = true;
            continue;
          }
          return finish(true);
        }
        i = end;
        recordNext = true;
        continue;
      }
    }
    i++;
  }
  return finish(false);
}

function findUnclosedWrapperWithCloserAfter(
  ctx: ScanContext,
  bodyStart: number,
  bodyEnd: number,
  afterPos: number,
  opts: CloserLookaheadOptions,
  skipTag?: (tag: ProtocolWrapperTag) => boolean,
  gluedCloserAtAfter = false,
  allowTrailingForOpener?: (openPos: number) => boolean,
): number {
  if (bodyStart >= bodyEnd) return -1;
  const { text, lower } = ctx;

  const candidates: { tag: ProtocolWrapperTag; openPos: number }[] = [];
  for (let t = 0; t < PROTOCOL_WRAPPER_TAGS.length; t++) {
    const tag = PROTOCOL_WRAPPER_TAGS[t];
    const openPositions = ctx.getTagOpenPositions(tag);
    if (openPositions.length === 0) continue;
    const closeLen = tag.length + 3;
    const lastClose = lastPosInRange(ctx.getTagClosePositions(tag), bodyStart, bodyEnd - closeLen + 1);
    const searchFrom = lastClose === -1 ? bodyStart : lastClose + closeLen;
    const openPos = firstPosInRange(openPositions, searchFrom, bodyEnd - (tag.length + 2) + 1);
    if (openPos !== -1 && !skipTag?.(tag)) {
      candidates.push({ tag, openPos });
    }
  }
  if (candidates.length === 0) return -1;
  if (candidates.length > 1) candidates.sort((a, b) => a.openPos - b.openPos);

  for (let c = 0; c < candidates.length; c++) {
    const { tag, openPos } = candidates[c];
    const closeTag = `</${ tag }>`;
    if (gluedCloserAtAfter && findGluedCloserEnd(text, lower, afterPos, closeTag) !== -1) {
      return openPos;
    }
    const effectiveOpts = allowTrailingForOpener?.(openPos)
      ? { ...opts, allowTrailingTextOnCloser: true, allowTrailingInUnclosedChar: undefined }
      : opts;
    if (hasProtocolCloserAfter(ctx, tag, afterPos, effectiveOpts)) {
      return openPos;
    }
  }
  return -1;
}

// ─── Primitive 2: Scoped Wrapper-Closer Finder ──────────────────────────────

function findHiddenWrapperCloseEnd(
  ctx: ScanContext,
  tag: ProtocolWrapperTag,
  from: number,
  streaming: boolean,
): number {
  const lastCloseIdx = ctx.getLastCloseIdx(tag);
  if (lastCloseIdx === -1 || from > lastCloseIdx) return -1;

  const memo = ctx.getHiddenCloseMemo(tag, streaming);
  const cached = memo.get(from);
  if (cached !== undefined) return cached;

  const { text, lower } = ctx;
  const openTag = `<${ tag }>`;
  const closeTag = `</${ tag }>`;
  const unquotedOpts: CloserLookaheadOptions = { requireCloserLine: false, trackOpenPairing: false, streaming: false };
  const visited: number[] = [];
  const finish = (result: number): number => {
    for (let v = 0; v < visited.length; v++) memo.set(visited[v], result);
    return result;
  };

  let i = from;
  let recordNext = true;
  while (i <= lastCloseIdx) {
    const chCode = text.charCodeAt(i);
    const isLineStart = i === 0 || text.charCodeAt(i - 1) === 10;
    const hit = memo.get(i);
    if (hit !== undefined) return finish(hit);
    if (recordNext || isLineStart || chCode === 60 || chCode === 96) {
      visited.push(i);
      recordNext = false;
    }

    if (isLineStart) {
      const fence = scanFenceFrom(ctx, i);
      if (fence) {
        if (fence.closed) {
          const { hasClose, balanced } = isBalancedTagInsideRange(
            ctx, fence.contentStart, fence.closeLineStart, tag,
          );
          // Invariant I3: skip closed fence only if balanced or another unquoted </TAG> follows.
          if (!hasClose || balanced || hasProtocolCloserAfter(ctx, tag, fence.blockEnd, unquotedOpts)) {
            i = fence.blockEnd;
            recordNext = true;
            continue;
          }
        }
        // Invariant I3: never let an unclosed or parity-inverted fence hide </TAG>.
        i = fence.contentStart;
        recordNext = true;
        continue;
      }
    }

    if (chCode === 96 && !isEscapedAt(text, i)) {
      const span = scanInlineSpan(text, i);
      if (span.closeEnd !== -1) {
        const { hasClose, balanced } = isBalancedTagInsideRange(
          ctx, span.openEnd, span.closeEnd - span.ticks, tag,
        );
        if (!hasClose || streaming || balanced || hasProtocolCloserAfter(ctx, tag, span.closeEnd, unquotedOpts)) {
          i = span.closeEnd;
          recordNext = true;
          continue;
        }
      }
      i = span.openEnd;
      recordNext = true;
      continue;
    }

    if (chCode === 60 && lower.startsWith(closeTag, i)) return finish(i + closeTag.length);
    i++;
  }
  return finish(-1);
}

function findFenceParityInversionOpener(ctx: ScanContext, fence: ScannedFence, streaming: boolean): number {
  const cached = ctx.getParityOpenerCached(fence.open.lineStart, streaming);
  if (cached !== undefined) return cached;

  const hasInfo = fence.open.trail.trim().length > 0;
  const result = findUnclosedWrapperWithCloserAfter(
    ctx,
    fence.contentStart,
    fence.closeLineStart,
    fence.blockEnd,
    {
      requireCloserLine:           true,
      trackOpenPairing:            true,
      streaming,
      allowTrailingInUnclosedChar: hasInfo ? undefined : fence.open.fenceChar,
    },
    tag => hasInfo && isPureFencedMention(ctx.text, fence, `<${ tag }>`),
    fence.gluedCloser,
    openPos => hasNestedInfoFenceOpenerInRange(ctx, fence, openPos),
  );
  ctx.setParityOpenerCached(fence.open.lineStart, streaming, result);
  return result;
}

function isBrokenInlineSpanSwallowingWrapper(
  ctx: ScanContext,
  spanStart: number,
  openEnd: number,
  closeEnd: number,
  ticks: number,
  streaming: boolean,
): boolean {
  if (PURE_INLINE_TAG_MENTION_RE.test(ctx.text.slice(spanStart, closeEnd))) return false;
  return findUnclosedWrapperWithCloserAfter(
    ctx,
    openEnd,
    closeEnd - ticks,
    closeEnd,
    { requireCloserLine: false, trackOpenPairing: true, streaming },
  ) !== -1;
}

function findOpenFenceStreamingHoldback(ctx: ScanContext, contentStart: number): number | null {
  const { text, lower } = ctx;
  if (!text.includes('<', contentStart)) return null;

  const openAtRe = new RegExp(`<(?:${ WRAPPER_TAG_ALT })>`, 'y');
  let k = contentStart;
  while (k < text.length) {
    if (k === 0 || text.charCodeAt(k - 1) === 10) {
      const nested = scanFenceFrom(ctx, k);
      if (nested && nested.closed && findFenceParityInversionOpener(ctx, nested, true) === -1) {
        k = nested.blockEnd;
        continue;
      }
    }
    if (text.charCodeAt(k) === 60) {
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
  const ctx = new ScanContext(tail);
  const { lower } = ctx;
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
    if (i === 0 || tail.charCodeAt(i - 1) === 10) {
      const fence = scanFenceFrom(ctx, i, streaming);
      if (fence) {
        if (fence.closed) {
          const { hasClose, balanced } = isBalancedTagInsideRange(
            ctx, fence.contentStart, fence.closeLineStart, 'agent_done',
          );
          if (hasClose && !balanced && !isPureFencedMention(tail, fence, '</agent_done>')) {
            const absClose = lower.indexOf('</agent_done>', fence.contentStart);
            if (
              absClose !== -1 &&
              absClose < fence.closeLineStart &&
              isProtocolCloserLineAt(tail, absClose, absClose + 13) &&
              !hasProtocolCloserAfter(ctx, 'agent_done', fence.blockEnd, {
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

        const holdbackPos = findOpenFenceStreamingHoldback(ctx, fence.contentStart);
        const closeIdx = lower.indexOf('</agent_done>', fence.contentStart);
        if (closeIdx !== -1 && closeIdx < (holdbackPos ?? tail.length)) {
          return isProtocolCloserLineAt(tail, closeIdx, closeIdx + 13) ? closedAt(closeIdx) : openAt(closeIdx);
        }
        if (holdbackPos !== null) return openAt(holdbackPos);
        const lastLt = tail.lastIndexOf('<');
        return openAt(lastLt >= fence.contentStart && '</agent_done>'.startsWith(lower.slice(lastLt)) ? lastLt : tail.length);
      }
    }

    if (tail.charCodeAt(i) === 96 && !isEscapedAt(tail, i)) {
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

    if (tail.charCodeAt(i) === 60) {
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

function findEarliestUnclosedFenceWrapper(ctx: ScanContext, contentStart: number): number {
  const { text, lower } = ctx;
  if (!text.includes('<', contentStart)) return -1;

  const openAtRe = new RegExp(`<(${ WRAPPER_TAG_ALT })>`, 'y');
  let k = contentStart;
  while (k < text.length) {
    if (k === 0 || text.charCodeAt(k - 1) === 10) {
      const nested = scanFenceFrom(ctx, k);
      if (nested && nested.closed && findFenceParityInversionOpener(ctx, nested, false) === -1) {
        k = nested.blockEnd;
        continue;
      }
    }
    if (text.charCodeAt(k) === 96 && !isEscapedAt(text, k)) {
      const span = scanInlineSpan(text, k);
      const valid = span.closeEnd !== -1 && !isBrokenInlineSpanSwallowingWrapper(ctx, k, span.openEnd, span.closeEnd, span.ticks, false);
      k = valid ? span.closeEnd : span.openEnd;
      continue;
    }
    if (text.charCodeAt(k) === 60) {
      openAtRe.lastIndex = k;
      const match = openAtRe.exec(lower);
      if (match && findHiddenWrapperCloseEnd(ctx, match[1] as ProtocolWrapperTag, k + match[0].length, false) !== -1) {
        return k;
      }
    }
    k++;
  }
  return -1;
}

function scanOuter(text: string, streaming: boolean, convertA2a: boolean): ScanOuterResult {
  if (!text.includes('<') && (!convertA2a || !text.includes('⟦'))) {
    return { text, changed: false, hasOverheard: false };
  }

  const ctx = new ScanContext(text);
  const { lower } = ctx;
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
    if (i === 0 || text.charCodeAt(i - 1) === 10) {
      const fence = scanFenceFrom(ctx, i);
      if (fence) {
        if (fence.closed) {
          const parityOpener = findFenceParityInversionOpener(ctx, fence, streaming);
          i = parityOpener !== -1 ? parityOpener : fence.blockEnd;
          continue;
        }
        if (streaming) {
          const holdbackPos = findOpenFenceStreamingHoldback(ctx, fence.contentStart);
          if (holdbackPos !== null) truncateAt(holdbackPos);
          break;
        }
        const wrapperStart = findEarliestUnclosedFenceWrapper(ctx, fence.contentStart);
        if (wrapperStart !== -1) {
          i = wrapperStart;
          continue;
        }
        break;
      }
    }

    if (text.charCodeAt(i) === 96 && !isEscapedAt(text, i)) {
      const span = scanInlineSpan(text, i);
      if (span.closeEnd !== -1) {
        i = isBrokenInlineSpanSwallowingWrapper(ctx, i, span.openEnd, span.closeEnd, span.ticks, streaming)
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

    if (text.charCodeAt(i) === 60) {
      openAtRe.lastIndex = i;
      const openMatch = openAtRe.exec(lower);
      if (openMatch) {
        const tag = openMatch[1] as ProtocolWrapperTag;
        const openEnd = i + openMatch[0].length;
        const closeEnd = findHiddenWrapperCloseEnd(ctx, tag, openEnd, streaming);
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
