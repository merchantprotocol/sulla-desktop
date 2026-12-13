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

interface MaskedSegments {
  text:     string;
  sentinel: string;
  segments: string[];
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

const LINE_PROTOCOL_WRAPPER_RE = /^[ \t]*<(?:(?:AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|ABORT_WORKFLOW|overheard|speak|citations)\b|\/(?:AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|ABORT_WORKFLOW|overheard|speak|citations)>)/i;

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

function findTrailingProtocolWrappersStart(text: string, from: number): number {
  const lower = asciiLower(text);
  let cursor = text.length;
  let bestStart = text.length;

  while (cursor > from) {
    while (cursor > from && (text[cursor - 1] === ' ' || text[cursor - 1] === '\t' || text[cursor - 1] === '\n' || text[cursor - 1] === '\r')) {
      cursor--;
    }
    if (cursor <= from || text[cursor - 1] !== '>') break;

    let matchedTag: string | null = null;
    for (const tag of PROTOCOL_WRAPPER_TAGS) {
      const closeTag = `</${ tag }>`;
      if (cursor - closeTag.length >= from && lower.startsWith(closeTag, cursor - closeTag.length)) {
        matchedTag = tag;
        break;
      }
    }
    if (!matchedTag) break;

    const closeTag = `</${ matchedTag }>`;
    const closeStart = cursor - closeTag.length;
    const openTag = `<${ matchedTag }>`;
    let lineStartOpen = -1;
    let searchFrom = closeStart - openTag.length;
    while (searchFrom >= from) {
      const openStart = lower.lastIndexOf(openTag, searchFrom);
      if (openStart < from) break;
      const firstCloseAfterOpen = lower.indexOf(closeTag, openStart + openTag.length);
      if (firstCloseAfterOpen !== closeStart) break;
      if (isLineStart(text, from, openStart)) {
        lineStartOpen = openStart;
        break;
      }
      if (openStart === 0) break;
      searchFrom = openStart - 1;
    }
    if (lineStartOpen === -1) break;

    bestStart = lineStartOpen;
    cursor = lineStartOpen;
  }

  return bestStart;
}

function findUnmatchedProtocolCloseInInlineTail(text: string, from: number): number {
  const tailLower = asciiLower(text.slice(from));
  let earliest = -1;

  for (const tag of PROTOCOL_WRAPPER_TAGS) {
    const openTag = `<${ tag }>`;
    const re = new RegExp(`</?${ tag }>`, 'g');
    let open = false;
    let match: RegExpExecArray | null;
    while ((match = re.exec(tailLower)) !== null) {
      if (match[0] === openTag) {
        open = true;
      } else if (open) {
        open = false;
      } else {
        const absIdx = from + match.index;
        if (earliest === -1 || absIdx < earliest) {
          earliest = absIdx;
        }
        break;
      }
    }
  }

  return earliest;
}

function findTrailingDoneCloseStart(text: string, from: number, limit: number, streaming: boolean): number {
  let end = limit;
  while (end > from && (text[end - 1] === ' ' || text[end - 1] === '\t' || text[end - 1] === '\n' || text[end - 1] === '\r')) {
    end--;
  }
  const closeTag = '</agent_done>';
  if (end - closeTag.length >= from) {
    const start = end - closeTag.length;
    if (asciiLower(text.slice(start, end)) === closeTag && isLineStart(text, from, start)) {
      return start;
    }
  }
  if (streaming && limit === text.length && end > from) {
    const lastNl = text.lastIndexOf('\n', end - 1);
    const lineStart = lastNl >= from ? lastNl + 1 : from;
    let tagStart = lineStart;
    while (tagStart < end && (text[tagStart] === ' ' || text[tagStart] === '\t')) tagStart++;
    const tail = text.slice(tagStart, end);
    if (tail.startsWith('</') && closeTag.startsWith(asciiLower(tail))) {
      return tagStart;
    }
  }
  return limit;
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
      if (runEnd - j === ticks) return runEnd;
      j = runEnd;
      continue;
    }
    j++;
  }
  return -1;
}

function findMarkdownCodeRanges(text: string, streaming: boolean, options: MaskMarkdownCodeOptions = {}): [number, number][] {
  const ranges: [number, number][] = [];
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
                const trailingWrappersStart = findTrailingProtocolWrappersStart(text, contentStart);
                blockEnd = options.unmaskTrailingDoneClose
                  ? findTrailingDoneCloseStart(text, contentStart, trailingWrappersStart, streaming)
                  : trailingWrappersStart;
              }
            }
            ranges.push([i, blockEnd]);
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
        ranges.push([i, closeEnd]);
        i = closeEnd;
        continue;
      }
      if (streaming && !text.includes('\n', openEnd)) {
        const unmatchedClose = findUnmatchedProtocolCloseInInlineTail(text, openEnd);
        const spanEnd = unmatchedClose === -1 ? text.length : unmatchedClose;
        ranges.push([i, spanEnd]);
        i = spanEnd;
        continue;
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

function unmaskBrokenProtocolWrappers(masked: MaskedSegments, implicitLeadingDoneOpen: boolean): MaskedSegments {
  if (masked.segments.length === 0) return masked;

  const placeholderRe = new RegExp(`${ escapeRegExp(masked.sentinel) }(\\d+)\u0000`, 'g');
  let text = masked.text;
  const segments = [...masked.segments];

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
            const segLower = asciiLower(segments[idx] ?? '');
            const lastOpen = segLower.lastIndexOf(openTag);
            if (lastOpen === -1) continue;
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

      if (openPos !== null) {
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

  return { text, sentinel: masked.sentinel, segments };
}

function maskMarkdownCode(text: string, streaming: boolean, options: MaskMarkdownCodeOptions = {}): MaskedSegments {
  const ranges = findMarkdownCodeRanges(text, streaming, options);
  if (ranges.length === 0) return { text, sentinel: '', segments: [] };

  const sentinel = createSentinel(text, 'CODE');
  const segments: string[] = [];
  let out = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    out += text.slice(cursor, start);
    const index = segments.push(text.slice(start, end)) - 1;
    out += `${ sentinel }${ index }\u0000`;
    cursor = end;
  }
  out += text.slice(cursor);
  return unmaskBrokenProtocolWrappers(
    { text: out, sentinel, segments },
    Boolean(options.unmaskTrailingDoneClose),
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
  const close = /<\/AGENT_DONE>/i.exec(maskedTail.text);
  if (!streaming && !close) return null;
  let maskedBody = close ? maskedTail.text.slice(0, close.index) : maskedTail.text;
  if (!close) {
    const lastTag = maskedBody.lastIndexOf('</');
    if (lastTag >= 0 && '</agent_done>'.startsWith(maskedBody.slice(lastTag).toLowerCase())) {
      maskedBody = maskedBody.slice(0, lastTag);
    }
  }
  if (/<(?:overheard|AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|ABORT_WORKFLOW|speak|KEY_RESULT|BLOCKER_REASON|UNBLOCK_REQUIREMENTS|STATUS_REPORT|STATUS_MESSAGE)\b/i.test(maskedBody)) {
    return null;
  }
  let body = restoreSegments(maskedBody, maskedTail);
  // The prompt requests this footer as control metadata, not reply text.
  body = body.replace(/^[\t ]*Needs user input:[^\r\n]*(?:\r?\n|$)/gim, '');
  const prose = body.split(/<citations\b/i, 1)[0].trim();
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

/** Protocol tags that wrap the "end of turn" — everything after the opening
 *  tag is an internal control payload the user must never see. The opening
 *  tag alone is a complete signal to stop rendering, even before the close
 *  arrives. */
const PARTIAL_WRAPPER_START_RE = /<(AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|ABORT_WORKFLOW|overheard|speak|citations)\b/i;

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
  const bounded = match ? cleaned.slice(0, match.index) : holdBackPartialOpener(cleaned);
  return restoreSegments(restoreSegments(bounded, maskedA2a), maskedCode).trim();
}

const WRAPPER_OPENERS = ['<agent_done', '<agent_blocked', '<agent_continue', '<abort_workflow', '<overheard', '<speak', '<citations'];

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
