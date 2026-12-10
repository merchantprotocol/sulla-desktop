// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** One simple command from a shell line, with its words unquoted. */
export interface ShellSegment {
  /** Unquoted words, redirections removed. A `$` or backtick stays in the word text. */
  readonly words: readonly string[];
}

/**
 * Splits a shell command line into simple commands. It is deliberately small:
 * it understands quotes, escapes, list/pipe operators, subshell parens,
 * redirections and here-documents, which is enough to tell what each simple
 * command touches. It never evaluates anything.
 */
export class ShellCommandSegmenter {
  segment(command: string): ShellSegment[] {
    return new ShellSegmentScan(command).run();
  }
}

/** Single-use scanning state for one command line. */
class ShellSegmentScan {
  private readonly segments: ShellSegment[] = [];
  private words: string[] = [];
  private word = '';
  private inWord = false;
  /** The next word is a redirection target, not an argument. */
  private skipNextWord = false;
  /** The skipped word is a here-document delimiter. */
  private nextIsHeredoc = false;
  private readonly pendingHeredocs: string[] = [];
  private i = 0;

  constructor(private readonly src: string) {}

  run(): ShellSegment[] {
    const src = this.src;
    for (this.i = 0; this.i < src.length; this.i++) {
      const ch = src[this.i];

      if (ch === '\\') {
        if (this.i + 1 < src.length && src[this.i + 1] !== '\n') this.word += src[this.i + 1];
        this.inWord = true;
        this.i++;
      } else if (ch === '\'') {
        const end = src.indexOf('\'', this.i + 1);
        const stop = end === -1 ? src.length : end;
        this.word += src.slice(this.i + 1, stop);
        this.inWord = true;
        this.i = stop;
      } else if (ch === '"') {
        this.readDoubleQuoted();
      } else if (ch === ' ' || ch === '\t') {
        this.endWord();
      } else if (ch === '&' && src[this.i + 1] === '>') {
        // `&>file` redirects both streams; it is not a list operator.
        this.endWord();
        this.i++;
        this.readRedirection();
      } else if (ch === '<' || ch === '>') {
        if (this.inWord && /^\d+$/.test(this.word)) this.resetWord(); // fd number belongs to the redirection
        else this.endWord();
        this.readRedirection();
      } else if (ch === '\n') {
        this.endSegment();
        this.skipHeredocBodies();
      } else if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
        this.endSegment();
      } else {
        this.word += ch;
        this.inWord = true;
      }
    }
    this.endSegment();

    return this.segments;
  }

  private readDoubleQuoted(): void {
    const src = this.src;
    this.i++;
    while (this.i < src.length && src[this.i] !== '"') {
      if (src[this.i] === '\\' && this.i + 1 < src.length && '"\\$`'.includes(src[this.i + 1])) {
        this.word += src[this.i + 1];
        this.i += 2;
        continue;
      }
      this.word += src[this.i];
      this.i++;
    }
    this.inWord = true;
  }

  /** Consumes a redirection operator starting at `this.i`; leaves `this.i` on its last char. */
  private readRedirection(): void {
    const src = this.src;
    let j = this.i;
    let angles = '';
    while (j < src.length && (src[j] === '<' || src[j] === '>')) angles += src[j++];
    if (src[j] === '|') j++;
    if (src[j] === '&') {
      // `2>&1` / `>&-` duplicate a descriptor and carry no file word.
      const start = ++j;
      while (j < src.length && /[0-9-]/.test(src[j])) j++;
      if (j > start) {
        this.i = j - 1;
        return;
      }
    }
    if (angles === '<<<') {
      // A here-string's word is data, not a command or a path.
      this.skipNextWord = true;
    } else if (angles.startsWith('<<')) {
      if (src[j] === '-') j++;
      this.skipNextWord = true;
      this.nextIsHeredoc = true;
    } else {
      this.skipNextWord = true;
    }
    this.i = j - 1;
  }

  private skipHeredocBodies(): void {
    while (this.pendingHeredocs.length) {
      const delimiter = this.pendingHeredocs.shift() as string;
      let lineStart = this.i + 1;
      while (lineStart <= this.src.length) {
        const nl = this.src.indexOf('\n', lineStart);
        const lineEnd = nl === -1 ? this.src.length : nl;
        const line = this.src.slice(lineStart, lineEnd);
        this.i = lineEnd;
        if (line.replace(/^\t+/, '') === delimiter || nl === -1) break;
        lineStart = lineEnd + 1;
      }
    }
  }

  private resetWord(): void {
    this.word = '';
    this.inWord = false;
  }

  private endWord(): void {
    if (!this.inWord) return;
    if (this.skipNextWord) {
      this.skipNextWord = false;
      if (this.nextIsHeredoc) {
        this.nextIsHeredoc = false;
        this.pendingHeredocs.push(this.word);
      }
    } else {
      this.words.push(this.word);
    }
    this.resetWord();
  }

  private endSegment(): void {
    this.endWord();
    if (this.words.length) this.segments.push({ words: this.words });
    this.words = [];
    this.skipNextWord = false;
    this.nextIsHeredoc = false;
  }
}
