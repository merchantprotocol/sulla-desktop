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
 * This module is the single source of truth for the stripping regexes so every
 * code path that touches user-facing content can import it.
 */

// Outer wrappers
const AGENT_DONE_RE = /<AGENT_DONE>([\s\S]*?)<\/AGENT_DONE>/gi;
const AGENT_BLOCKED_RE = /<AGENT_BLOCKED>([\s\S]*?)<\/AGENT_BLOCKED>/gi;
const AGENT_CONTINUE_RE = /<AGENT_CONTINUE>([\s\S]*?)<\/AGENT_CONTINUE>/gi;

// Deliberately silent voice turn. The body is a private, short-lived note kept
// in graph history so the model can recognise the same overheard conversation
// on later turns. It must never reach the UI, TTS or relay; the agent saves
// the gist to memory itself.
const OVERHEARD_RE = /<overheard>([\s\S]*?)<\/overheard>/gi;

// Voice TTS tags (extracted earlier by BaseNode; strip if they leak through)
const SPEAK_RE = /<speak>([\s\S]*?)<\/speak>/gi;

// Workflow abort signal
const ABORT_WORKFLOW_RE = /<ABORT_WORKFLOW>([\s\S]*?)<\/ABORT_WORKFLOW>/gi;

// Citations block — extracted separately by CitationExtractor and surfaced as
// a CitationRow in the transcript; never shown as visible text.
const CITATIONS_RE = /<citations>([\s\S]*?)<\/citations>/gi;

const A2A_MARKER_RE = /⟦SULLA_A2A:([A-Za-z0-9_-]+)⟧/g;

type CodeSegmentKind = 'closed_fence' | 'open_fence' | 'inline';
type FenceChar = '`' | '~';

interface CodeSegmentMeta {
  kind:        CodeSegmentKind;
  fenceChar?:  FenceChar;
  fenceLen?:   number;
  quoteDepth?: number;
}

interface CodeRange extends CodeSegmentMeta {
  start:                  number;
  end:                    number;
  streamingOpenHoldback?: boolean;
}

interface OpenFenceHoldback {
  segmentIndex: number;
}

interface MaskedSegments {
  text:               string;
  sentinel:           string;
  segments:           string[];
  meta?:              CodeSegmentMeta[];
  openFenceHoldback?: OpenFenceHoldback;
}

function createSentinel(text: string, label: string): string {
  let sentinel = `\u0000SULLA_${ label }_`;
  let suffix = 0;
  while (text.includes(sentinel)) {
    sentinel = `\u0000SULLA_${ label }_${ ++suffix }_`;
  }
  return sentinel;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 1;
}

const PROTOCOL_WRAPPER_TAGS = [
  'agent_done',
  'agent_blocked',
  'agent_continue',
  'abort_workflow',
  'overheard',
  'speak',
  'citations',
] as const;

/** Protocol tags that wrap the "end of turn" — everything after the opening
 *  tag is an internal control payload the user must never see. The opening
 *  tag alone is a complete signal to stop rendering, even before the close
 *  arrives. */
const PARTIAL_WRAPPER_START_RE = /<(AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|ABORT_WORKFLOW|overheard|speak|citations)\b/i;

const STRICT_WRAPPER_OPEN_RE = /<(AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|ABORT_WORKFLOW|overheard|speak|citations)>/i;

const WRAPPER_OPENERS = ['<agent_done', '<agent_blocked', '<agent_continue', '<abort_workflow', '<overheard', '<speak', '<citations'];

const LINE_PROTOCOL_WRAPPER_RE = /^[ \t]*<(?:(?:AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|ABORT_WORKFLOW|overheard|speak|citations)\b|\/(?:AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|ABORT_WORKFLOW|overheard|speak|citations)>)/i;

const PURE_INLINE_TAG_MENTION_RE = /^`+\s*`?<[a-z_]+>`?\s*`+$/i;

const INLINE_STREAM_INNER_PROTOCOL_TAGS = [
  'status_report',
  'status_message',
  'key_result',
  'blocker_reason',
  'unblock_requirements',
] as const;

const INLINE_STREAM_PROTOCOL_TAGS = [
  ...PROTOCOL_WRAPPER_TAGS,
  ...INLINE_STREAM_INNER_PROTOCOL_TAGS,
] as const;

const INLINE_STREAM_PROTOCOL_OPENERS = INLINE_STREAM_PROTOCOL_TAGS.map(tag => `<${ tag }`);

const INLINE_STREAM_INNER_CLOSING_OPENERS = INLINE_STREAM_INNER_PROTOCOL_TAGS.map(tag => `</${ tag }`);

const INLINE_STREAM_COMPLETE_TAG_RE = new RegExp(
  `^<(?:${ INLINE_STREAM_PROTOCOL_TAGS.join('|') })>[ \\t\`]*$`,
);

const INLINE_STREAM_CLOSING_INNER_TAG_SINGLE_TICK_RE = new RegExp(
  `^<\\/(?:${ INLINE_STREAM_INNER_PROTOCOL_TAGS.join('|') })>$`,
);

const INLINE_STREAM_CLOSING_INNER_TAG_MULTI_TICK_RE = new RegExp(
  `^<\\/(?:${ INLINE_STREAM_INNER_PROTOCOL_TAGS.join('|') })>[ \\t\`]*$`,
);

interface MaskMarkdownCodeOptions {
  unmaskTrailingDoneClose?: boolean;
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, ch => ch.toLowerCase());
}

function isLineStart(text: string, from: number, index: number): boolean {
  let k = index;
  while (k > from && (text[k - 1] === ' ' || text[k - 1] === '\t')) k--;
  return k === from || text[k - 1] === '\n';
}

function parseFenceLinePrefix(text: string, lineStart: number, lineEnd: number): { pos: number; quoteDepth: number } {
  let pos = lineStart;
  let quoteDepth = 0;
  while (pos < lineEnd) {
    while (pos < lineEnd && (text[pos] === ' ' || text[pos] === '\t')) pos++;
    if (pos < lineEnd && text[pos] === '>') {
      quoteDepth++;
      pos++;
      continue;
    }
    break;
  }
  return { pos, quoteDepth };
}

function findEarliestCompleteProtocolWrapper(text: string, from: number): { start: number; end: number } | null {
  const lower = asciiLower(text);
  let earliestStart = text.length;
  let earliestEnd = -1;

  for (const tag of PROTOCOL_WRAPPER_TAGS) {
    const openTag = `<${ tag }>`;
    const closeTag = `</${ tag }>`;
    const openIdx = lower.indexOf(openTag, from);
    if (openIdx === -1 || openIdx >= earliestStart) continue;
    const closeIdx = lower.indexOf(closeTag, openIdx + openTag.length);
    if (closeIdx !== -1) {
      earliestStart = openIdx;
      earliestEnd = closeIdx + closeTag.length;
    }
  }

  return earliestEnd === -1 ? null : { start: earliestStart, end: earliestEnd };
}

function findEarliestCompleteProtocolWrapperStart(text: string, from: number): number {
  return findEarliestCompleteProtocolWrapper(text, from)?.start ?? text.length;
}

function hasCompleteProtocolWrapper(text: string): boolean {
  return findEarliestCompleteProtocolWrapper(text, 0) !== null;
}

function shouldRejectClosedInlineSpan(body: string, ticks: number): boolean {
  const openerRe = new RegExp(PARTIAL_WRAPPER_START_RE.source, 'gi');
  const lower = asciiLower(body);
  let match: RegExpExecArray | null;
  while ((match = openerRe.exec(body)) !== null) {
    const tag = asciiLower(match[1]);
    const closeTag = `</${ tag }>`;
    if (!lower.includes(closeTag, match.index + match[0].length)) {
      if (body.includes('\n')) return true;
      const prefix = body.slice(0, match.index);
      if (/[.!?]\s/.test(prefix)) return true;
      if (ticks === 1 && /^[ \t]/.test(prefix)) return true;
    }
  }
  return false;
}

function shouldMaskUnclosedStreamingInlineSpan(tail: string, ticks: number): boolean {
  if (ticks === 1 && /^[ \t]/.test(tail)) return false;
  if (hasCompleteProtocolWrapper(tail)) return false;

  const candidate = ticks === 1 ? tail : tail.replace(/^[ \t`]+/, '');
  const candidateLower = asciiLower(candidate);

  if (
    /^<[a-z_]*$/.test(candidateLower) &&
    INLINE_STREAM_PROTOCOL_OPENERS.some(opener => opener.startsWith(candidateLower))
  ) {
    return true;
  }

  if (
    /^<\/[a-z_]*$/.test(candidateLower) &&
    INLINE_STREAM_INNER_CLOSING_OPENERS.some(opener => opener.startsWith(candidateLower))
  ) {
    return true;
  }

  if (INLINE_STREAM_COMPLETE_TAG_RE.test(candidateLower)) {
    return true;
  }

  return ticks === 1
    ? INLINE_STREAM_CLOSING_INNER_TAG_SINGLE_TICK_RE.test(candidateLower)
    : INLINE_STREAM_CLOSING_INNER_TAG_MULTI_TICK_RE.test(candidateLower);
}

function findTrailingProtocolCloseStart(
  text: string,
  from: number,
  limit: number,
  streaming: boolean,
  unmaskTrailingDoneClose: boolean,
): number {
  const lower = asciiLower(text);
  let bestEnd = limit;
  let cursor = limit;

  while (cursor > from) {
    let end = cursor;
    while (end > from && (text[end - 1] === ' ' || text[end - 1] === '\t' || text[end - 1] === '\n' || text[end - 1] === '\r')) {
      end--;
    }

    let matchedStart = -1;
    const candidateTags = streaming && unmaskTrailingDoneClose ? (['agent_done'] as const) : PROTOCOL_WRAPPER_TAGS;
    for (const tag of candidateTags) {
      const closeTag = `</${ tag }>`;
      if (end - closeTag.length >= from) {
        const start = end - closeTag.length;
        if (lower.startsWith(closeTag, start) && isLineStart(text, from, start)) {
          matchedStart = start;
          break;
        }
      }
    }

    if (matchedStart !== -1) {
      bestEnd = matchedStart;
      cursor = matchedStart;
      continue;
    }

    if (unmaskTrailingDoneClose && streaming && cursor === text.length && end > from) {
      const lastNl = text.lastIndexOf('\n', end - 1);
      const lineStart = lastNl >= from ? lastNl + 1 : from;
      let tagStart = lineStart;
      while (tagStart < end && (text[tagStart] === ' ' || text[tagStart] === '\t')) tagStart++;
      const tail = text.slice(tagStart, end);
      if (tail.startsWith('<') && '</agent_done>'.startsWith(asciiLower(tail))) {
        return tagStart;
      }
    }

    break;
  }

  return bestEnd;
}

function findInlineCodeClose(text: string, from: number, ticks: number): number {
  let j = from;
  while (j < text.length) {
    if (text[j] === '\n') {
      // Inline code spans cannot cross a paragraph break (blank line) or a
      // line-starting protocol wrapper opener/closer.
      let k = j + 1;
      while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
      if (k < text.length && (text[k] === '\n' || (text[k] === '\r' && text[k + 1] === '\n'))) {
        return -1;
      }
      if (k < text.length && text[k] === '<') {
        const nextNl = text.indexOf('\n', k);
        const line = text.slice(k, nextNl === -1 ? text.length : nextNl);
        if (LINE_PROTOCOL_WRAPPER_RE.test(line)) {
          return -1;
        }
      }
      j++;
      continue;
    }
    if (text[j] === '`') {
      let runEnd = j;
      while (runEnd < text.length && text[runEnd] === '`') runEnd++;
      if (runEnd - j === ticks) {
        const body = text.slice(from, j);
        if (shouldRejectClosedInlineSpan(body, ticks)) {
          return -1;
        }
        return runEnd;
      }
      j = runEnd;
      continue;
    }
    j++;
  }
  return -1;
}

function findOpenFenceStreamingHoldback(text: string, contentStart: number): number | null {
  const body = text.slice(contentStart);
  const match = STRICT_WRAPPER_OPEN_RE.exec(body);
  if (match) {
    return contentStart + match.index;
  }
  const lt = body.lastIndexOf('<');
  if (lt >= 0) {
    const tail = asciiLower(body.slice(lt));
    if (!/\s/.test(tail) && WRAPPER_OPENERS.some(opener => opener.startsWith(tail))) {
      return contentStart + lt;
    }
  }
  return null;
}

function findMarkdownCodeRanges(text: string, streaming: boolean, options: MaskMarkdownCodeOptions = {}): CodeRange[] {
  const ranges: CodeRange[] = [];
  let i = 0;

  while (i < text.length) {
    if (i === 0 || text[i - 1] === '\n') {
      const lineEnd = text.indexOf('\n', i);
      const curHeaderEnd = lineEnd === -1 ? text.length : lineEnd;
      const openPrefix = parseFenceLinePrefix(text, i, curHeaderEnd);
      const p = openPrefix.pos;
      const fenceChar = text[p];
      if (fenceChar === '`' || fenceChar === '~') {
        let fenceEnd = p;
        while (fenceEnd < curHeaderEnd && text[fenceEnd] === fenceChar) fenceEnd++;
        const fenceLen = fenceEnd - p;
        if (fenceLen >= 3) {
          const info = text.slice(fenceEnd, curHeaderEnd);
          // CommonMark: backtick fence info strings cannot contain backticks.
          if (fenceChar === '~' || !info.includes('`')) {
            let blockEnd = text.length;
            let closed = false;
            let streamingOpenHoldback = false;
            if (lineEnd !== -1) {
              const contentStart = lineEnd + 1;
              let lineStart = contentStart;
              while (lineStart < text.length) {
                const nextNl = text.indexOf('\n', lineStart);
                const curLineEnd = nextNl === -1 ? text.length : nextNl;
                const closePrefix = parseFenceLinePrefix(text, lineStart, curLineEnd);
                if (closePrefix.quoteDepth === openPrefix.quoteDepth) {
                  let closeEnd = closePrefix.pos;
                  while (closeEnd < curLineEnd && text[closeEnd] === fenceChar) closeEnd++;
                  const closeLen = closeEnd - closePrefix.pos;
                  if (closeLen >= fenceLen) {
                    let trail = closeEnd;
                    while (trail < curLineEnd && (text[trail] === ' ' || text[trail] === '\t' || text[trail] === '\r')) trail++;
                    if (trail === curLineEnd) {
                      blockEnd = curLineEnd;
                      closed = true;
                      break;
                    }
                  }
                }
                if (nextNl === -1) break;
                lineStart = nextNl + 1;
              }
              if (!closed) {
                if (!streaming) {
                  const earliestWrapperStart = findEarliestCompleteProtocolWrapperStart(text, contentStart);
                  blockEnd = Math.min(blockEnd, earliestWrapperStart);
                  blockEnd = findTrailingProtocolCloseStart(
                    text,
                    contentStart,
                    blockEnd,
                    false,
                    Boolean(options.unmaskTrailingDoneClose),
                  );
                } else {
                  const holdbackPos = findOpenFenceStreamingHoldback(text, contentStart);
                  if (holdbackPos !== null) {
                    blockEnd = holdbackPos;
                    streamingOpenHoldback = true;
                    if (!options.unmaskTrailingDoneClose && info.trim() === '') {
                      blockEnd = findTrailingProtocolCloseStart(
                        text,
                        contentStart,
                        blockEnd,
                        true,
                        false,
                      );
                    }
                  } else if (options.unmaskTrailingDoneClose) {
                    blockEnd = findTrailingProtocolCloseStart(
                      text,
                      contentStart,
                      blockEnd,
                      true,
                      true,
                    );
                  } else if (info.trim() === '') {
                    blockEnd = findTrailingProtocolCloseStart(
                      text,
                      contentStart,
                      blockEnd,
                      true,
                      false,
                    );
                  }
                }
              }
            }
            ranges.push({
              start:      i,
              end:        blockEnd,
              kind:       closed ? 'closed_fence' : 'open_fence',
              fenceChar,
              fenceLen,
              quoteDepth: openPrefix.quoteDepth,
              ...(streamingOpenHoldback ? { streamingOpenHoldback: true } : {}),
            });
            if (streamingOpenHoldback) break;
            i = blockEnd;
            continue;
          }
        }
      }
    }

    if (text[i] === '`' && !isEscapedAt(text, i)) {
      let openEnd = i;
      while (openEnd < text.length && text[openEnd] === '`') openEnd++;
      const ticks = openEnd - i;
      const closeEnd = findInlineCodeClose(text, openEnd, ticks);
      if (closeEnd !== -1) {
        ranges.push({ start: i, end: closeEnd, kind: 'inline' });
        i = closeEnd;
        continue;
      }
      if (streaming && !text.includes('\n', openEnd)) {
        const tail = text.slice(openEnd);
        if (shouldMaskUnclosedStreamingInlineSpan(tail, ticks)) {
          ranges.push({ start: i, end: text.length, kind: 'inline' });
          i = text.length;
          continue;
        }
      }
      i = openEnd;
      continue;
    }

    i++;
  }

  return ranges;
}

function collectPlaceholders(slice: string, sentinel: string): number[] {
  const pattern = new RegExp(`${ escapeRegExp(sentinel) }(\\d+)\u0000`, 'g');
  const indices: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(slice)) !== null) {
    indices.push(Number(match[1]));
  }
  return indices;
}

function hasFollowingOpenFence(
  preceding: number[],
  fromPos: number,
  fenceChar: FenceChar | undefined,
  meta: CodeSegmentMeta[],
): boolean {
  if (!fenceChar) return false;
  for (let q = fromPos + 1; q < preceding.length; q++) {
    const nextMeta = meta[preceding[q]];
    if (nextMeta?.kind === 'open_fence' && nextMeta.fenceChar === fenceChar) {
      return true;
    }
  }
  return false;
}

function hasNestedFenceOpener(
  seg: string,
  fenceChar: FenceChar | undefined,
  fenceLen: number | undefined,
  quoteDepth: number | undefined,
): boolean {
  if (!fenceChar || fenceLen === undefined || quoteDepth === undefined) return false;
  const firstNl = seg.indexOf('\n');
  if (firstNl === -1) return false;
  const lastNl = seg.lastIndexOf('\n');
  if (lastNl <= firstNl) return false;

  let lineStart = firstNl + 1;
  while (lineStart < lastNl) {
    const nextNl = seg.indexOf('\n', lineStart);
    const lineEnd = nextNl === -1 || nextNl > lastNl ? lastNl : nextNl;
    const prefix = parseFenceLinePrefix(seg, lineStart, lineEnd);
    if (prefix.quoteDepth === quoteDepth) {
      let fenceEnd = prefix.pos;
      while (fenceEnd < lineEnd && seg[fenceEnd] === fenceChar) fenceEnd++;
      if (fenceEnd - prefix.pos >= fenceLen) {
        const info = seg.slice(fenceEnd, lineEnd);
        if ((fenceChar === '~' || !info.includes('`')) && info.trim().length > 0) {
          return true;
        }
      }
    }
    if (nextNl === -1) break;
    lineStart = nextNl + 1;
  }
  return false;
}

function isPureFencedTagMention(seg: string, openTag: string, quoteDepth = 0): boolean {
  const firstNl = seg.indexOf('\n');
  if (firstNl === -1) return false;
  const lastNl = seg.lastIndexOf('\n');
  if (lastNl <= firstNl) return false;
  let interior = seg.slice(firstNl + 1, lastNl);
  if (quoteDepth > 0) {
    interior = interior.split('\n').map(line => line.replace(/^(?:[ \t]*>)*/, '')).join('\n');
  }
  return asciiLower(interior.trim()) === openTag;
}

function hasFenceBodyAfterOpener(seg: string, lastOpen: number, openTagLen: number, quoteDepth = 0): boolean {
  const lastNl = seg.lastIndexOf('\n');
  if (lastNl === -1 || lastOpen + openTagLen >= lastNl) return false;
  let after = seg.slice(lastOpen + openTagLen, lastNl);
  if (quoteDepth > 0) {
    after = after.replace(/\n(?:[ \t]*>)+/g, '\n');
  }
  return after.trim().length > 0;
}

function isStandaloneLineAt(text: string, start: number, end: number): boolean {
  const prevNl = start > 0 ? text.lastIndexOf('\n', start - 1) : -1;
  const lineStart = prevNl === -1 ? 0 : prevNl + 1;
  const nextNl = text.indexOf('\n', end);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  return /^[ \t]*$/.test(text.slice(lineStart, start)) && /^[ \t]*\r?$/.test(text.slice(end, lineEnd));
}

function hasGluedFenceDoneClose(
  seg: string,
  fenceChar: FenceChar | undefined,
  fenceLen: number | undefined,
  quoteDepth: number | undefined,
): boolean {
  if (!fenceChar || fenceLen === undefined || quoteDepth === undefined) return false;
  const segLower = asciiLower(seg);
  if (segLower.includes('<agent_done>') || !segLower.includes('</agent_done>')) return false;
  const firstNl = seg.indexOf('\n');
  if (firstNl === -1) return false;
  const lastNl = seg.lastIndexOf('\n');
  if (lastNl <= firstNl) return false;

  let lineStart = firstNl + 1;
  while (lineStart < lastNl) {
    const nextNl = seg.indexOf('\n', lineStart);
    const lineEnd = nextNl === -1 || nextNl > lastNl ? lastNl : nextNl;
    const prefix = parseFenceLinePrefix(seg, lineStart, lineEnd);
    if (prefix.quoteDepth === quoteDepth) {
      let fenceEnd = prefix.pos;
      while (fenceEnd < lineEnd && seg[fenceEnd] === fenceChar) fenceEnd++;
      if (fenceEnd - prefix.pos >= fenceLen && segLower.startsWith('</agent_done>', fenceEnd)) {
        return true;
      }
    }
    if (nextNl === -1) break;
    lineStart = nextNl + 1;
  }
  return false;
}

function unmaskBrokenProtocolWrappers(
  masked: MaskedSegments,
  implicitLeadingDoneOpen: boolean,
  streaming: boolean,
): MaskedSegments {
  if (masked.segments.length === 0) return masked;

  const placeholderRe = new RegExp(`${ escapeRegExp(masked.sentinel) }(\\d+)\u0000`, 'g');
  let text = masked.text;
  const segments = [...masked.segments];
  const meta = masked.meta ?? [];

  for (let pass = 0; pass < segments.length; pass++) {
    const lower = asciiLower(text);
    const toUnmask = new Set<number>();

    for (const tag of PROTOCOL_WRAPPER_TAGS) {
      const openTag = `<${ tag }>`;
      const closeTag = `</${ tag }>`;
      const tokenRe = new RegExp(`</?${ tag }>`, 'g');
      let openPos: number | null = null;
      let lastCloseEnd = 0;
      let implicitOpenPending = implicitLeadingDoneOpen && tag === 'agent_done';
      let match: RegExpExecArray | null;

      while ((match = tokenRe.exec(lower)) !== null) {
        const tokenEnd = match.index + match[0].length;
        if (match[0] === openTag) {
          if (openPos === null) {
            openPos = match.index;
            implicitOpenPending = false;
          }
        } else if (openPos !== null) {
          openPos = null;
          lastCloseEnd = tokenEnd;
        } else if (implicitOpenPending) {
          implicitOpenPending = false;
          lastCloseEnd = tokenEnd;
        } else {
          const preceding = collectPlaceholders(text.slice(lastCloseEnd, match.index), masked.sentinel);
          let candidate = -1;
          for (let p = preceding.length - 1; p >= 0; p--) {
            const idx = preceding[p];
            const segMeta = meta[idx];
            const seg = segments[idx] ?? '';
            if (PURE_INLINE_TAG_MENTION_RE.test(seg)) continue;
            if (segMeta?.kind === 'closed_fence' && isPureFencedTagMention(seg, openTag, segMeta.quoteDepth)) {
              continue;
            }
            const segLower = asciiLower(seg);
            const lastOpen = segLower.lastIndexOf(openTag);
            if (lastOpen === -1) continue;
            if (
              segMeta?.kind === 'closed_fence' &&
              !hasFollowingOpenFence(preceding, p, segMeta.fenceChar, meta) &&
              !hasNestedFenceOpener(seg, segMeta.fenceChar, segMeta.fenceLen, segMeta.quoteDepth) &&
              (!hasFenceBodyAfterOpener(seg, lastOpen, openTag.length, segMeta.quoteDepth) || !isStandaloneLineAt(text, match.index, tokenEnd))
            ) {
              continue;
            }
            if (lastOpen > segLower.lastIndexOf(closeTag)) {
              candidate = idx;
              break;
            }
            if (candidate === -1) candidate = idx;
          }
          if (candidate !== -1) toUnmask.add(candidate);
          lastCloseEnd = tokenEnd;
        }
      }

      if (implicitOpenPending && openPos === null) {
        const remaining = collectPlaceholders(text, masked.sentinel);
        for (const idx of remaining) {
          const segMeta = meta[idx];
          const seg = segments[idx] ?? '';
          if (
            segMeta?.kind === 'closed_fence' &&
            hasGluedFenceDoneClose(seg, segMeta.fenceChar, segMeta.fenceLen, segMeta.quoteDepth)
          ) {
            toUnmask.add(idx);
            break;
          }
        }
      }

      if (!streaming && openPos !== null) {
        const following = collectPlaceholders(text.slice(openPos + openTag.length), masked.sentinel);
        let candidate = -1;
        for (const idx of following) {
          const segLower = asciiLower(segments[idx] ?? '');
          const firstClose = segLower.indexOf(closeTag);
          if (firstClose === -1) continue;
          const firstOpen = segLower.indexOf(openTag);
          if (firstOpen === -1 || firstClose < firstOpen) {
            candidate = idx;
            break;
          }
          if (candidate === -1) candidate = idx;
        }
        if (candidate !== -1) toUnmask.add(candidate);
      }
    }

    if (toUnmask.size === 0) break;

    placeholderRe.lastIndex = 0;
    text = text.replace(placeholderRe, (placeholder, rawIndex: string) => {
      const idx = Number(rawIndex);
      if (!toUnmask.has(idx)) return placeholder;
      const original = segments[idx] ?? '';
      segments[idx] = '';
      return original;
    });
  }

  return { text, sentinel: masked.sentinel, segments, meta, openFenceHoldback: masked.openFenceHoldback };
}

function maskMarkdownCode(text: string, streaming: boolean, options: MaskMarkdownCodeOptions = {}): MaskedSegments {
  const ranges = findMarkdownCodeRanges(text, streaming, options);
  if (ranges.length === 0) return { text, sentinel: '', segments: [], meta: [] };

  const sentinel = createSentinel(text, 'CODE');
  const segments: string[] = [];
  const meta: CodeSegmentMeta[] = [];
  let openFenceHoldback: OpenFenceHoldback | undefined;
  let out = '';
  let cursor = 0;
  for (const range of ranges) {
    out += text.slice(cursor, range.start);
    const index = segments.push(text.slice(range.start, range.end)) - 1;
    meta.push({
      kind:       range.kind,
      fenceChar:  range.fenceChar,
      fenceLen:   range.fenceLen,
      quoteDepth: range.quoteDepth,
    });
    if (range.streamingOpenHoldback && openFenceHoldback === undefined) {
      openFenceHoldback = { segmentIndex: index };
    }
    out += `${ sentinel }${ index }\u0000`;
    cursor = range.end;
  }
  out += text.slice(cursor);
  return unmaskBrokenProtocolWrappers(
    { text: out, sentinel, segments, meta, openFenceHoldback },
    Boolean(options.unmaskTrailingDoneClose),
    streaming,
  );
}

function maskA2aMarkers(text: string): MaskedSegments {
  if (!A2A_MARKER_RE.test(text)) {
    A2A_MARKER_RE.lastIndex = 0;
    return { text, sentinel: '', segments: [] };
  }
  A2A_MARKER_RE.lastIndex = 0;
  const sentinel = createSentinel(text, 'A2A');
  const segments: string[] = [];
  const replaced = text.replace(A2A_MARKER_RE, marker => `${ sentinel }${ segments.push(marker) - 1 }\u0000`);
  return { text: replaced, sentinel, segments };
}

function restoreSegments(text: string, masked: MaskedSegments): string {
  if (masked.segments.length === 0) return text;
  const pattern = new RegExp(`${ escapeRegExp(masked.sentinel) }(\\d+)\u0000`, 'g');
  return text.replace(pattern, (_placeholder, index: string) => masked.segments[Number(index)] ?? '');
}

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
  const maskedTail = maskMarkdownCode(tail, streaming, { unmaskTrailingDoneClose: true });
  let close = /<\/AGENT_DONE>/i.exec(maskedTail.text);
  let maskedBody = close ? maskedTail.text.slice(0, close.index) : maskedTail.text;
  if (streaming && maskedTail.openFenceHoldback) {
    const token = `${ maskedTail.sentinel }${ maskedTail.openFenceHoldback.segmentIndex }\u0000`;
    const tokenPos = maskedTail.text.indexOf(token);
    if (tokenPos !== -1 && (!close || close.index >= tokenPos + token.length)) {
      close = null;
      maskedBody = maskedTail.text.slice(0, tokenPos + token.length);
    }
  }
  if (!streaming && !close) return null;
  if (!close) {
    const lastTag = maskedBody.lastIndexOf('<');
    if (lastTag >= 0 && '</agent_done>'.startsWith(maskedBody.slice(lastTag).toLowerCase())) {
      maskedBody = maskedBody.slice(0, lastTag);
    }
  }
  if (/<(?:overheard|AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|ABORT_WORKFLOW|speak|KEY_RESULT|BLOCKER_REASON|UNBLOCK_REQUIREMENTS|STATUS_REPORT|STATUS_MESSAGE)\b/i.test(maskedBody)) {
    return null;
  }
  const maskedProse = maskedBody.split(/<citations\b/i, 1)[0];
  let body = restoreSegments(maskedBody, maskedTail);
  // The prompt requests this footer as control metadata, not reply text.
  body = body.replace(/^[\t ]*Needs user input:[^\r\n]*(?:\r?\n|$)/gim, '');
  const prose = restoreSegments(maskedProse, maskedTail)
    .replace(/^[\t ]*Needs user input:[^\r\n]*(?:\r?\n|$)/gim, '')
    .trim();
  if (!/\r?\n[\t ]*\r?\n/.test(prose) || !/\*\*[^*\r\n]+\*\*/.test(prose) || !/`[^`\r\n]+`/.test(prose)) return null;
  if (!close) return body;
  const rest = restoreSegments(maskedTail.text.slice(close.index + close[0].length), maskedTail);
  return body + rest;
}

/** Strip protocol wrappers for durable UI history without flattening A2A cards. */
export function stripProtocolTagsForUi(text: string | null | undefined): string {
  if (!text) return '';
  const formattedReply = unwrapFormattedDoneReply(text);
  const source = formattedReply ?? text;
  const maskedCode = maskMarkdownCode(source, false);
  const maskedA2a = maskA2aMarkers(maskedCode.text);
  const stripped = stripUnmaskedProtocolTags(maskedA2a.text, false);
  const restored = restoreSegments(restoreSegments(stripped, maskedA2a), maskedCode);
  return formattedReply !== null || stripped !== maskedA2a.text ? restored.trim() : restored;
}

// Inner tags (can appear standalone if the LLM partially formats)
const KEY_RESULT_RE = /<\/?KEY_RESULT>/gi;
const BLOCKER_REASON_RE = /<\/?BLOCKER_REASON>/gi;
const UNBLOCK_REQUIREMENTS_RE = /<\/?UNBLOCK_REQUIREMENTS>/gi;
const STATUS_REPORT_RE = /<\/?STATUS_REPORT>/gi;
const STATUS_MESSAGE_RE = /<\/?STATUS_MESSAGE>/gi;

function stripUnmaskedProtocolTags(text: string, convertA2a: boolean): string {
  const stripped = text
    .replace(AGENT_DONE_RE, '')
    .replace(AGENT_BLOCKED_RE, '')
    .replace(AGENT_CONTINUE_RE, '')
    .replace(OVERHEARD_RE, '')
    .replace(ABORT_WORKFLOW_RE, '')
    .replace(CITATIONS_RE, '')
    .replace(SPEAK_RE, '')
    .replace(KEY_RESULT_RE, '')
    .replace(BLOCKER_REASON_RE, '')
    .replace(UNBLOCK_REQUIREMENTS_RE, '')
    .replace(STATUS_REPORT_RE, '')
    .replace(STATUS_MESSAGE_RE, '');
  return convertA2a ? stripped.replace(A2A_MARKER_RE, marker => a2aMarkersToText(marker)) : stripped;
}

/**
 * Strip all agent-protocol XML tags from a string without altering producer
 * whitespace. If the input is falsy, returns ''.
 */
export function stripProtocolTags(text: string | null | undefined): string {
  if (!text) return '';
  const maskedCode = maskMarkdownCode(text, false);
  const stripped = stripUnmaskedProtocolTags(maskedCode.text, true);
  return restoreSegments(stripped, maskedCode);
}

/**
 * Streaming-aware strip. Runs the same pair-removal as `stripProtocolTags`
 * and additionally truncates the buffer at the first opening protocol tag,
 * even if its closing tag hasn't arrived yet.
 *
 * Rationale: the pair regexes (`<FOO>...</FOO>`) can't match a half-streamed
 * `<AGENT_DONE>\nsummary...` until the `</AGENT_DONE>` arrives. Without this
 * truncation the partial wrapper leaks into the streaming bubble — the user
 * sees `<AGENT_DONE` sitting below their response until the stream closes.
 * A leading DONE wrapper with a formatted reply is unwrapped first; other
 * control bodies remain hidden.
 */
export function stripProtocolTagsStreaming(text: string | null | undefined): string {
  if (!text) return '';
  // Keep durable A2A markers intact for the renderer. Converting them to
  // readable model-history text here leaks their private body into Standard
  // and Brief; the renderer uses the marker to hide the bubble and build a
  // Detailed agent-message row instead.
  const source = unwrapFormattedDoneReply(text, true) ?? text;
  const maskedCode = maskMarkdownCode(source, true);
  const maskedA2a = maskA2aMarkers(maskedCode.text);
  const cleaned = stripUnmaskedProtocolTags(maskedA2a.text, false);
  const match = PARTIAL_WRAPPER_START_RE.exec(cleaned);
  let bounded = match ? cleaned.slice(0, match.index) : holdBackPartialOpener(cleaned);
  if (maskedCode.openFenceHoldback) {
    const token = `${ maskedCode.sentinel }${ maskedCode.openFenceHoldback.segmentIndex }\u0000`;
    const tokenPos = bounded.indexOf(token);
    if (tokenPos !== -1) {
      bounded = bounded.slice(0, tokenPos + token.length);
    }
  }
  return restoreSegments(restoreSegments(bounded, maskedA2a), maskedCode).trim();
}

/** A flush can land mid-tag (`…answer. <AGE`). Emitting that and then the
 *  truncated `…answer.` on the next flush shrinks the stream, and consumers
 *  that only expect it to grow (mobile streaming TTS) restart the reply.
 *  Hold back a trailing fragment that could still become a wrapper opener. */
function holdBackPartialOpener(text: string): string {
  const lt = text.lastIndexOf('<');
  if (lt < 0) return text;
  const tail = text.slice(lt).toLowerCase();
  if (/\s/.test(tail)) return text;
  const partial = WRAPPER_OPENERS.some(opener => opener.startsWith(tail) || (opener === '<channel:' && tail.startsWith(opener)));
  return partial ? text.slice(0, lt).trim() : text;
}

/** True when a model response deliberately represents an overheard, silent turn. */
export function isOverheardProtocolTurn(text: string | null | undefined): boolean {
  if (!text) return false;
  const maskedCode = maskMarkdownCode(text, false);
  OVERHEARD_RE.lastIndex = 0;
  return OVERHEARD_RE.test(maskedCode.text);
}
