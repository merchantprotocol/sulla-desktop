// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Options controlling spoken sentence chunking for low-latency TTS synthesis. */
export interface SpokenSentenceSplitOptions {
  /** Maximum characters for chunks after the first (default: 180). */
  maxChars?:      number;
  /** Maximum characters for the very first chunk to minimize time-to-first-audio (default: 60). */
  firstMaxChars?: number;
}

/**
 * Sanitizes Sulla agent replies (Visual Reply HTML, protocol tags, citations,
 * and markdown) into clean spoken plain text, detects blank/non-speech Whisper
 * transcripts, and splits text into short natural chunks for Kokoro TTS.
 */
export class SpokenTextSanitizer {
  private static readonly DEFAULT_FIRST_MAX_CHARS = 60;
  private static readonly DEFAULT_MAX_CHARS = 180;
  private static readonly MIN_CLAUSE_RATIO = 0.3;

  private static readonly SPEAK_BLOCK_RE = /<speak\b[^>]*>([\s\S]*?)<\/speak>/gi;

  private static readonly NON_SPOKEN_BLOCKS: readonly RegExp[] = [
    /<style\b[^>]*>[\s\S]*?<\/style>/gi,
    /<script\b[^>]*>[\s\S]*?<\/script>/gi,
    /<head\b[^>]*>[\s\S]*?<\/head>/gi,
    /<citations\b[^>]*>[\s\S]*?<\/citations>/gi,
    /<AGENT_DONE\b[^>]*>[\s\S]*?<\/AGENT_DONE>/gi,
    /<AGENT_BLOCKED\b[^>]*>[\s\S]*?<\/AGENT_BLOCKED>/gi,
    /<AGENT_CONTINUE\b[^>]*>[\s\S]*?<\/AGENT_CONTINUE>/gi,
    /<overheard\b[^>]*>[\s\S]*?<\/overheard>/gi,
    /<ABORT_WORKFLOW\b[^>]*>[\s\S]*?<\/ABORT_WORKFLOW>/gi,
    /<channel:([^\s>]+)[^>]*>[\s\S]*?<\/channel:\1\s*>/gi,
    /<channel:[^>]+>[\s\S]*?<\/channel:[^>]+>/gi,
    /<!--[\s\S]*?-->/g,
  ];

  private static readonly SELF_CLOSING_PROTOCOL_RE =
    /<(?:AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|overheard|ABORT_WORKFLOW|citations|speak|source|KEY_RESULT|BLOCKER_REASON|UNBLOCK_REQUIREMENTS|STATUS_REPORT|STATUS_MESSAGE|channel:[^\s/>]+)[^>]*\/\s*>/gi;

  private static readonly UNCLOSED_PROTOCOL_RE =
    /<(?:AGENT_DONE|AGENT_BLOCKED|AGENT_CONTINUE|overheard|ABORT_WORKFLOW|citations)\b[^>]*>[\s\S]*$/gi;

  private static readonly A2A_MARKER_RE = /⟦SULLA_A2A:[A-Za-z0-9_-]+⟧/g;

  private static readonly FENCED_CODE_RE = /(?:```|~~~)[\s\S]*?(?:```|~~~)/g;

  private static readonly BLOCK_HTML_TAG_RE =
    /<\/?(?:br|p|div|li|ul|ol|h[1-6]|tr|td|th|section|article|header|footer|aside|main|nav|blockquote|pre|hr|table|thead|tbody|tfoot)\b[^>]*\/?>/gi;

  private static readonly REMAINING_TAG_RE = /<\/?[A-Za-z!?][^>]*>/g;

  private static readonly ENTITY_RE = /&(?:#[xX]([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g;

  private static readonly NAMED_ENTITIES: Readonly<Record<string, string>> = {
    amp:    '&',
    lt:     '<',
    gt:     '>',
    quot:   '"',
    apos:   '\'',
    nbsp:   ' ',
    mdash:  '—',
    ndash:  '–',
    hellip: '...',
    rsquo:  '\'',
    lsquo:  '\'',
    rdquo:  '"',
    ldquo:  '"',
    copy:   '©',
    bull:   ' ',
  };

  private static readonly BLANK_TOKEN_RE =
    /(?:\[\s*(?:blank[_\s-]*audio|silence|silent|inaudible|unintelligible|music(?:\s+playing)?|applause|laughter|laughing|noise|background\s+noise|sigh(?:ing)?|cough(?:ing)?|static|beep(?:ing)?|ringing|no[_\s-]*speech|crosstalk|typing|clicking|breathing|hum(?:ming)?)\s*\]|\(\s*(?:blank[_\s-]*audio|silence|silent|inaudible|unintelligible|music(?:\s+playing)?|applause|laughter|laughing|noise|background\s+noise|sigh(?:ing)?|cough(?:ing)?|static|beep(?:ing)?|ringing|no[_\s-]*speech|crosstalk|typing|clicking|breathing|hum(?:ming)?)\s*\))/gi;

  private static readonly MUSIC_SYMBOLS_RE = /[♪♫♩♬]+/g;
  private static readonly HAS_WORD_CHAR_RE = /[\p{L}\p{N}]/u;

  private static readonly ABBREVIATIONS: ReadonlySet<string> = new Set([
    'dr.',
    'mr.',
    'mrs.',
    'ms.',
    'prof.',
    'sr.',
    'jr.',
    'st.',
    'vs.',
    'etc.',
    'e.g.',
    'i.e.',
    'u.s.',
    'u.k.',
    'u.n.',
    'u.s.a.',
    'a.m.',
    'p.m.',
    'no.',
    'inc.',
    'ltd.',
    'corp.',
    'capt.',
    'gen.',
    'gov.',
    'sen.',
    'rep.',
    'rev.',
    'ph.d.',
    'm.d.',
  ]);

  private static readonly MULTI_DOT_ACRONYM_RE = /^(?:[a-z]\.){2,}$/i;

  /**
   * Converts raw agent output into clean, natural spoken text containing zero
   * HTML/XML tags, CSS rules, agent protocol wrappers, or markdown syntax.
   */
  sanitize(raw: string): string {
    if (!raw) {
      return '';
    }

    let text = this.extractSpeakBlocks(raw);

    for (const pattern of SpokenTextSanitizer.NON_SPOKEN_BLOCKS) {
      text = text.replace(pattern, ' ');
    }

    text = text
      .replace(SpokenTextSanitizer.SELF_CLOSING_PROTOCOL_RE, ' ')
      .replace(SpokenTextSanitizer.UNCLOSED_PROTOCOL_RE, ' ')
      .replace(SpokenTextSanitizer.A2A_MARKER_RE, ' ')
      .replace(SpokenTextSanitizer.FENCED_CODE_RE, ' ')
      .replace(SpokenTextSanitizer.BLOCK_HTML_TAG_RE, '\n')
      .replace(SpokenTextSanitizer.REMAINING_TAG_RE, '');

    text = this.decodeHtmlEntities(text);
    text = this.stripMarkdown(text);

    return text.replace(/\s+/g, ' ').trim();
  }

  /**
   * Returns true when a Whisper transcript contains no meaningful speech:
   * empty/whitespace-only, punctuation-only, or non-speech artifact tokens
   * such as `[BLANK_AUDIO]`, `(silence)`, `[inaudible]`, `[music]`, `[applause]`,
   * or `(laughter)`.
   */
  isBlankTranscript(text: string): boolean {
    if (!text) {
      return true;
    }

    const withoutArtifacts = text
      .replace(SpokenTextSanitizer.BLANK_TOKEN_RE, ' ')
      .replace(SpokenTextSanitizer.MUSIC_SYMBOLS_RE, ' ')
      .trim();

    if (withoutArtifacts.length === 0) {
      return true;
    }

    return !SpokenTextSanitizer.HAS_WORD_CHAR_RE.test(withoutArtifacts);
  }

  /**
   * Sanitizes input text and splits it into short spoken chunks sized for
   * low-latency Kokoro synthesis, preferring sentence boundaries (`.!?`),
   * then clause punctuation (`, ; : —`), then spaces, while keeping common
   * abbreviations intact.
   */
  splitIntoSpokenSentences(text: string, options: SpokenSentenceSplitOptions = {}): string[] {
    const clean = this.sanitize(text);

    if (!clean) {
      return [];
    }

    const firstMaxChars = Math.max(
      1,
      Math.floor(options.firstMaxChars ?? SpokenTextSanitizer.DEFAULT_FIRST_MAX_CHARS),
    );
    const maxChars = Math.max(
      1,
      Math.floor(options.maxChars ?? SpokenTextSanitizer.DEFAULT_MAX_CHARS),
    );

    const sentences = this.splitSentences(clean);
    const chunks: string[] = [];

    for (const sentence of sentences) {
      let rest = sentence.trim();

      while (rest.length > 0) {
        const limit = chunks.length === 0 ? firstMaxChars : maxChars;

        if (rest.length <= limit) {
          chunks.push(rest);
          break;
        }

        const cutIndex = this.findChunkBreakIndex(rest, limit);
        const piece = rest.slice(0, cutIndex).trim();

        if (piece.length > 0) {
          chunks.push(piece);
        }

        rest = rest.slice(cutIndex).trim();
      }
    }

    return chunks;
  }

  private extractSpeakBlocks(raw: string): string {
    const speakChunks: string[] = [];
    const matcher = new RegExp(SpokenTextSanitizer.SPEAK_BLOCK_RE.source, 'gi');
    let match = matcher.exec(raw);

    while (match !== null) {
      const inner = match[1].trim();

      if (inner.length > 0) {
        speakChunks.push(inner);
      }

      match = matcher.exec(raw);
    }

    if (speakChunks.length > 0) {
      return speakChunks.join(' ');
    }

    return raw;
  }

  private decodeHtmlEntities(text: string): string {
    return text.replace(
      SpokenTextSanitizer.ENTITY_RE,
      (full, hexCode: string | undefined, decCode: string | undefined, name: string | undefined) => {
        if (hexCode !== undefined) {
          const codePoint = Number.parseInt(hexCode, 16);

          return SpokenTextSanitizer.safeFromCodePoint(codePoint, full);
        }

        if (decCode !== undefined) {
          const codePoint = Number.parseInt(decCode, 10);

          return SpokenTextSanitizer.safeFromCodePoint(codePoint, full);
        }

        if (name !== undefined) {
          const replacement = SpokenTextSanitizer.NAMED_ENTITIES[name.toLowerCase()];

          if (replacement !== undefined) {
            return replacement;
          }
        }

        return full;
      },
    );
  }

  private stripMarkdown(text: string): string {
    let result = text
      // Inline code: keep short readable tokens, drop long symbol-heavy code expressions.
      .replace(/`([^`\n]*)`/g, (_match, inner: string) => {
        const trimmed = inner.trim();

        if (trimmed.length === 0) {
          return ' ';
        }
        if (trimmed.length > 40 && /[{}();=>[\]]/.test(trimmed)) {
          return ' ';
        }

        return trimmed;
      })
      .replace(/`+/g, '')
      // Markdown images -> alt text, links -> label, reference links -> label.
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
      // Bare URLs.
      .replace(/https?:\/\/[^\s)>"']+/gi, ' ')
      // Table divider rows and horizontal rules.
      .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, '\n')
      .replace(/^\s*(?:[-*_]\s*){3,}$/gm, '\n')
      // Table pipes.
      .replace(/\|/g, ' ')
      // Headings, blockquotes, task lists, unordered and ordered list markers.
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/\s+#+\s*$/gm, '')
      .replace(/^\s*>\s?/gm, '')
      .replace(/^\s*[-*+]\s+\[[ xX]\]\s+/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/^\s*\d+[.)]\s+/gm, '');

    // Strip bold, italic, and strikethrough markers (two passes handle nesting like **_text_**).
    for (let pass = 0; pass < 2; pass++) {
      result = result
        .replace(/\*\*\*([\s\S]*?)\*\*\*/g, '$1')
        .replace(/___([\s\S]*?)___/g, '$1')
        .replace(/\*\*([\s\S]*?)\*\*/g, '$1')
        .replace(/__([\s\S]*?)__/g, '$1')
        .replace(/~~([\s\S]*?)~~/g, '$1')
        .replace(/(^|[^\w*])\*([^\s*](?:[^*]*?[^\s*])?)\*(?=[^\w*]|$)/g, '$1$2')
        .replace(/(^|[^\w_])_([^\s_](?:[^_]*?[^\s_])?)_(?=[^\w_]|$)/g, '$1$2');
    }

    // Remove any remaining unmatched emphasis delimiters.
    return result
      .replace(/\*\*|__|~~/g, '')
      .replace(/(^|\s)[*_]+(?=\s|$)/g, '$1');
  }

  private splitSentences(text: string): string[] {
    const sentences: string[] = [];
    let start = 0;
    let i = 0;

    while (i < text.length) {
      const ch = text[i];

      if (ch !== '.' && ch !== '!' && ch !== '?') {
        i += 1;
        continue;
      }

      const punctStart = i;
      let punctEnd = i;

      while (punctEnd + 1 < text.length && (text[punctEnd + 1] === '.' || text[punctEnd + 1] === '!' || text[punctEnd + 1] === '?')) {
        punctEnd += 1;
      }

      const isSinglePeriod = punctStart === punctEnd && ch === '.';
      let tokenEnd = punctEnd;

      while (tokenEnd + 1 < text.length && SpokenTextSanitizer.isClosingQuoteOrBracket(text[tokenEnd + 1])) {
        tokenEnd += 1;
      }

      const followedByBreak = tokenEnd + 1 >= text.length || /\s/.test(text[tokenEnd + 1]);

      if (!followedByBreak) {
        i = tokenEnd + 1;
        continue;
      }

      if (isSinglePeriod && this.isAbbreviationAt(text, punctStart)) {
        i = tokenEnd + 1;
        continue;
      }

      const sentence = text.slice(start, tokenEnd + 1).trim();

      if (sentence.length > 0) {
        sentences.push(sentence);
      }

      start = tokenEnd + 1;
      while (start < text.length && /\s/.test(text[start])) {
        start += 1;
      }

      i = start;
    }

    if (start < text.length) {
      const trailing = text.slice(start).trim();

      if (trailing.length > 0) {
        sentences.push(trailing);
      }
    }

    return sentences;
  }

  private isAbbreviationAt(text: string, periodIndex: number): boolean {
    let tokenStart = periodIndex;

    while (tokenStart > 0 && /[A-Za-z.]/.test(text[tokenStart - 1])) {
      tokenStart -= 1;
    }

    const token = text.slice(tokenStart, periodIndex + 1).toLowerCase();

    if (SpokenTextSanitizer.ABBREVIATIONS.has(token)) {
      return true;
    }

    return SpokenTextSanitizer.MULTI_DOT_ACRONYM_RE.test(token);
  }

  private findChunkBreakIndex(text: string, limit: number): number {
    const window = text.slice(0, limit);
    const minClauseIndex = Math.floor(limit * SpokenTextSanitizer.MIN_CLAUSE_RATIO);

    // Prefer clause punctuation (`, ; : —`) followed by space or end of window.
    let bestClauseEnd = -1;

    for (let i = window.length - 1; i >= minClauseIndex; i--) {
      const ch = window[i];

      if (ch === ',' || ch === ';' || ch === ':' || ch === '—') {
        const nextChar = text[i + 1];

        if (nextChar === undefined || /\s/.test(nextChar) || ch === '—') {
          bestClauseEnd = i + 1;
          break;
        }
      }
    }

    if (bestClauseEnd > 0) {
      return bestClauseEnd;
    }

    // Fall back to word boundary at or before `limit`.
    if (text[limit] !== undefined && /\s/.test(text[limit])) {
      return limit;
    }

    const lastSpace = window.lastIndexOf(' ');

    if (lastSpace > 0) {
      return lastSpace;
    }

    return limit;
  }

  private static isClosingQuoteOrBracket(ch: string): boolean {
    return ch === '"' || ch === '\'' || ch === ')' || ch === ']' || ch === '”' || ch === '’';
  }

  private static safeFromCodePoint(codePoint: number, fallback: string): string {
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
      return fallback;
    }
    if (codePoint === 0xa0) {
      return ' ';
    }

    return String.fromCodePoint(codePoint);
  }
}
