// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Decides whether a field, flag, or variable name labels a credential. */
export class SecretKeyClassifier {
  /** Matched anywhere in a word once separators are removed (`apikey`, `PGPASSWORD`, `JSESSIONID`). */
  private static readonly SECRET_SUBSTRING = /password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|accountkey|credential|session|sessid|cookie|auth|csrf|xsrf/;
  /** Short aliases matched only as a whole name segment, so `passenger`, `keyboard`, `monkey` stay visible. */
  private static readonly SECRET_SEGMENT = /^(?:pass|pw|pwd|key|dsn|sid)$/;
  /** Harmless words removed before substring matching (`tokenizer`, `author`; never `authorization`). */
  private static readonly PUBLIC_WORD = /tokeniz(?:ers?|ations?|ed|es|ing|e)?|author(?!i[sz])/g;
  private static readonly PUBLIC_METADATA_KEY = /^(?:primary_key|foreign_key|public_key)$/;
  private static readonly PUBLIC_TOKEN_COUNT_KEY = /^(?:(?:input|output|total|max|prompt|completion|reasoning)_tokens|(?:cached|cache)(?:_[a-z0-9]+)*_tokens)$/;
  private static readonly NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

  /** True when any whitespace-separated word of `name` names a credential. */
  isSecret(name: string): boolean {
    return name.trim().split(/[ \t]+/).some(word => this.isSecretWord(word));
  }

  /** True for usage-count fields (`total_tokens`) whose value is a plain number. */
  isPublicCount(name: string, value: unknown): boolean {
    if (!SecretKeyClassifier.PUBLIC_TOKEN_COUNT_KEY.test(this.segments(name))) return false;
    if (typeof value === 'number') return Number.isFinite(value);
    return typeof value === 'string' && SecretKeyClassifier.NUMBER.test(value.trim());
  }

  private isSecretWord(word: string): boolean {
    const segmented = this.segments(word);
    if (!segmented || SecretKeyClassifier.PUBLIC_METADATA_KEY.test(segmented)) return false;
    const parts = segmented.split('_');
    if (parts.some(part => SecretKeyClassifier.SECRET_SEGMENT.test(part))) return true;
    return SecretKeyClassifier.SECRET_SUBSTRING.test(parts.join('').replace(SecretKeyClassifier.PUBLIC_WORD, ''));
  }

  /** `accessToken` / `X-Api-Key` / `connect.sid` → `access_token` / `x_api_key` / `connect_sid`. */
  private segments(name: string): string {
    return name.trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  }
}

/**
 * Finds string delimiters at a given escape level: `"` (0 backslashes), `\"` inside a JSON
 * string (1), `\\\"` inside a doubly-encoded string (3). A quote preceded by a run of `run`
 * backslashes is a delimiter at level `escapes` when `run % (2 * (escapes + 1)) === escapes`.
 */
export class EscapedQuoteScanner {
  isDelimiter(run: number, escapes: number): boolean {
    return run % (2 * (escapes + 1)) === escapes;
  }

  /** Index where the closing delimiter (including its backslashes) starts, or -1 when a line break or the end comes first. */
  closing(text: string, from: number, quote: string, escapes: number): number {
    let backslashes = 0;
    for (let index = from; index < text.length; index++) {
      const char = text[index];
      if (char === '\\') { backslashes++; continue }
      if (char === quote && this.isDelimiter(backslashes, escapes)) return index - escapes;
      if (char === '\r' || char === '\n') return -1;
      backslashes = 0;
    }
    return -1;
  }

  /** Index just past the bracket that closes the container opening at `start`; end of text when unclosed. */
  containerEnd(text: string, start: number, quote: string, escapes: number): number {
    let depth = 0;
    let inString = false;
    let backslashes = 0;
    for (let index = start; index < text.length; index++) {
      const char = text[index];
      if (char === '\\') { backslashes++; continue }
      const run = backslashes;
      backslashes = 0;
      if (char === quote && this.isDelimiter(run, escapes)) { inString = !inString; continue }
      if (inString) continue;
      if (char === '[' || char === '{') depth++;
      else if ((char === ']' || char === '}') && --depth === 0) return index + 1;
    }
    return text.length;
  }
}

/**
 * Redacts a whole JSON/YAML-flow array or object that sits under a credential-named key
 * (`{"api_keys":["…"]}`, `\"secrets\":{…}`), honouring the key's quote and escape level.
 */
export class SecretContainerRedactor {
  private readonly candidate = /(\\{0,3})(["']?)(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)\1\2([ \t]*:[ \t]*)(?=[[{])/g;

  constructor(private readonly keys: SecretKeyClassifier, private readonly quotes: EscapedQuoteScanner, private readonly mark: string) {}

  redact(text: string): string {
    if (!text.includes('[') && !text.includes('{')) return text;
    const pattern = new RegExp(this.candidate.source, this.candidate.flags);
    let output = '';
    let copied = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
      const [whole, escapes, quote, key, separator] = match;
      if (!this.keys.isSecret(key)) continue;
      const open = `${ escapes }${ quote }`;
      const valueEnd = this.quotes.containerEnd(text, match.index + whole.length, quote || '"', quote ? escapes.length : 0);
      output += `${ text.slice(copied, match.index) }${ open }${ key }${ open }${ separator }${ quote ? `${ open }${ this.mark }${ open }` : this.mark }`;
      copied = valueEnd;
      pattern.lastIndex = valueEnd;
    }
    return copied ? output + text.slice(copied) : text;
  }
}

/** Redacts `name = value` / `"name": "value"` pairs whose name is a credential. */
export class SecretAssignmentRedactor {
  /** Name (up to four words) and separator only; the value is matched separately so non-secret values are still scanned. */
  private readonly candidate = /(\\{0,3}["']?)(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+(?:[ \t]+[A-Za-z0-9_.-]+){0,3})(\\{0,3}["']?[ \t]*[:=][ \t]*)/g;
  private readonly quoteOpen = /(\\{0,3})(["'])/y;
  private readonly bare = /(?:(?:bearer|basic|token|digest|negotiate)[ \t]+)?[^\s,;&)}\]"'<>]+/iy;

  constructor(
    private readonly keys: SecretKeyClassifier,
    private readonly quotes: EscapedQuoteScanner,
    private readonly harmless: (value: string) => boolean,
    private readonly mark: string,
  ) {}

  redact(text: string): string {
    const pattern = new RegExp(this.candidate.source, this.candidate.flags);
    let output = '';
    let copied = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
      const [whole, open, key, separator] = match;
      if (!this.keys.isSecret(key)) continue;
      const value = this.valueAt(text, match.index + whole.length);
      if (!value) continue;
      pattern.lastIndex = value.end;
      if (this.keys.isPublicCount(key, value.content) || this.harmless(value.content.replace(LogSecretScrubber.SCHEME, ''))) continue;
      output += `${ text.slice(copied, match.index) }${ open }${ key }${ separator }${ value.open }${ this.mark }${ value.close }`;
      copied = value.end;
    }
    return copied ? output + text.slice(copied) : text;
  }

  /** The value starting at `start`: a quoted string (to its delimiter, or to the line end when unterminated) or a bare token. */
  private valueAt(text: string, start: number): { open: string; close: string; content: string; end: number } | null {
    const quoteOpen = new RegExp(this.quoteOpen.source, this.quoteOpen.flags);
    quoteOpen.lastIndex = start;
    const quoted = quoteOpen.exec(text);
    if (quoted) {
      const [open, escapes, quote] = quoted;
      const contentStart = start + open.length;
      const closing = this.quotes.closing(text, contentStart, quote, escapes.length);
      if (closing < 0) {
        const lineEnd = text.slice(contentStart).search(/[\r\n]/);
        const end = lineEnd < 0 ? text.length : contentStart + lineEnd;
        return { open, close: '', content: text.slice(contentStart, end), end };
      }
      return { open, close: open, content: text.slice(contentStart, closing), end: closing + open.length };
    }
    const bare = new RegExp(this.bare.source, this.bare.flags);
    bare.lastIndex = start;
    const token = bare.exec(text);
    return token ? { open: '', close: '', content: token[0], end: start + token[0].length } : null;
  }
}

/** Redacts the text of an XML/HTML element named like a credential (`<password>…</password>`, `<apiKey>…</apiKey>`). */
export class SecretElementRedactor {
  private readonly element = /<([A-Za-z][A-Za-z0-9_.:-]{0,63})((?:\s[^<>]{0,256})?)>([^<]*)<\/\1>/g;

  constructor(private readonly keys: SecretKeyClassifier, private readonly harmless: (value: string) => boolean, private readonly mark: string) {}

  redact(text: string): string {
    if (!text.includes('</')) return text;
    return text.replace(this.element, (match: string, name: string, attributes: string, content: string) => (
      this.keys.isSecret(name.replace(/^[^:]*:/, '')) && !this.harmless(content) ? `<${ name }${ attributes }>${ this.mark }</${ name }>` : match
    ));
  }
}

/** Redacts the password argument of a known command line (`mysql -proot`, `sshpass -p x`, `curl -u u:p`). */
export class CommandCredentialRule {
  constructor(private readonly command: RegExp, private readonly credential: RegExp, private readonly replacement: string) {}

  appliesTo(commandName: string): boolean {
    return this.command.test(commandName);
  }

  apply(segment: string): string {
    return segment.replace(this.credential, this.replacement);
  }
}

/** Finds command lines (one shell segment each) and applies the command-specific credential rules. */
export class CommandCredentialRedactor {
  private static readonly VALUE = String.raw`(?!\[REDACTED)("[^"\r\n]*"|'[^'\r\n]*'|[^\s"';&|]+)`;
  private readonly segment = /(?<![\w-])(mysql|mysqldump|mysqladmin|mariadb(?:-dump|-admin)?|sshpass|curl|(?:docker|podman|nerdctl)[ \t]+login)\b[^\r\n;&|]*/g;
  private readonly rules: CommandCredentialRule[];

  constructor() {
    const value = CommandCredentialRedactor.VALUE;
    this.rules = [
      new CommandCredentialRule(/^(?:mysql|mysqldump|mysqladmin|mariadb)/, new RegExp(`(\\s)-p${ value }`, 'g'), '$1-p[REDACTED]'),
      new CommandCredentialRule(/^sshpass$/, new RegExp(`(\\s)-p([ \\t]*)(?!-)${ value }`, 'g'), '$1-p$2[REDACTED]'),
      new CommandCredentialRule(/login$/, new RegExp(`(\\s)-p([ \\t]+|=)?(?!-)${ value }`, 'g'), '$1-p$2[REDACTED]'),
      new CommandCredentialRule(/^curl$/, /(\s(?:-u[ \t]*|--user[ \t=]+)["']?[^\s:"']*:)(?!\[REDACTED)([^\s"']+)/g, '$1[REDACTED]'),
    ];
  }

  redact(text: string): string {
    return text.replace(this.segment, (segment: string, command: string) => this.rules
      .filter(rule => rule.appliesTo(command))
      .reduce((current, rule) => rule.apply(current), segment));
  }
}

/**
 * Read-time credential scrubber for conversation logs, tool inputs/results, and saved task text.
 *
 * Logs are not scrubbed when written, so every reader that shows log content to a person or
 * another agent must pass it through here. It errs toward over-redaction: a false positive
 * hides a harmless value, a false negative shows a credential. Every pattern is linear or
 * bounded so hostile log text cannot stall the Electron main process.
 */
export class LogSecretScrubber {
  static readonly MARK = '[REDACTED]';
  static readonly SCHEME = /^(?:bearer|basic|token|digest|negotiate)\s+/i;
  private static readonly HARMLESS_VALUE = /^(?:null|undefined|true|false|none|\[REDACTED[^\]]*\]?)$/i;
  private static readonly MAX_DEPTH = 64;

  private readonly lineSecretAssignment: RegExp;
  private readonly flag: RegExp;
  private readonly mysqlPassword: RegExp;
  /** Rules that must run before name=value matching (multi-line or multi-pair values). */
  private readonly structuralRules: Array<[RegExp, string]>;
  /** Known credential shapes, applied last so they catch values with no telling name. */
  private readonly prefixRules: Array<[RegExp, string]>;

  constructor(
    private readonly keys: SecretKeyClassifier = new SecretKeyClassifier(),
    quotes: EscapedQuoteScanner = new EscapedQuoteScanner(),
    private readonly containers: SecretContainerRedactor = new SecretContainerRedactor(keys, quotes, LogSecretScrubber.MARK),
    private readonly assignments: SecretAssignmentRedactor = new SecretAssignmentRedactor(keys, quotes, value => LogSecretScrubber.isHarmlessText(value), LogSecretScrubber.MARK),
    private readonly commands: CommandCredentialRedactor = new CommandCredentialRedactor(),
    private readonly elements: SecretElementRedactor = new SecretElementRedactor(keys, value => LogSecretScrubber.isHarmlessText(value), LogSecretScrubber.MARK),
  ) {
    this.lineSecretAssignment = /(^[ \t]*)([A-Za-z0-9_.-]{1,64}(?:[ \t]+key)?)([ \t]*[:=][ \t]*)(?![ \t"'])([^\r\n]*)(?:(\r?\n)([ \t]+)([^\r\n]+))?/gmi;
    this.flag = /(^|\s)(--?[A-Za-z0-9_.-]+)(=|[ \t]+)(?!-)("[^"\r\n]*"|'[^'\r\n]*'|[^\s"']+)/g;
    this.mysqlPassword = /(^|\s)(-p)(?=[A-Z0-9!@#$%^&*._-])([^\s"']+)/g;
    this.structuralRules = [
      [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, '[REDACTED PRIVATE KEY]'],
      // Scheme is bounded so long dotted/kebab runs cannot make each start position rescan the run.
      [/\b([a-z][a-z0-9+.-]{0,31}:\/\/[^/@\s:]*:)[^/\s?#]*@(?=[^@\s/]+(?:[/:?#]|$))/gi, '$1[REDACTED]@'],
      // A long token-shaped user with no password (`https://<token>@github.com/...`).
      [/\b(https?:\/\/)[A-Za-z0-9_-]{20,}@(?=[^@\s/]+(?:[/:?#]|$))/gi, '$1[REDACTED]@'],
      [/\b(hooks\.slack(?:-gov)?\.com\/(?:services|workflows|triggers)\/)[^\s"'<>?#]+/gi, '$1[REDACTED]'],
      [/\b((?:discord(?:app)?\.com|canary\.discord\.com|ptb\.discord\.com)\/api\/(?:v\d+\/)?webhooks\/)[^\s"'<>?#]+/gi, '$1[REDACTED]'],
      [/\b((?:machine[ \t\r\n]+\S+(?:[ \t\r\n]+(?:login|account|port)[ \t\r\n]+\S+)*|default(?:[ \t\r\n]+(?:login|account|port)[ \t\r\n]+\S+)+)[ \t\r\n]+password[ \t\r\n]+)(?!\[REDACTED)\S+/g, '$1[REDACTED]'],
      [/\b((?:set-)?cookie[ \t]*:[ \t]*)[^\r\n"]+/gi, '$1[REDACTED]'],
      [/([?&](?:sig|signature|x-amz-signature)=)[^&\s"'#]+/gi, '$1[REDACTED]'],
      [/\bbearer[ \t]+(?!\[REDACTED)[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]'],
    ];
    this.prefixRules = [
      [/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})/g, '[REDACTED TOKEN]'],
      [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/g, '[REDACTED TOKEN]'],
      [/\bwhsec_[A-Za-z0-9+/=]{16,}/g, '[REDACTED TOKEN]'],
      [/\bglpat-[A-Za-z0-9_-]{16,}/g, '[REDACTED TOKEN]'],
      [/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED TOKEN]'],
      [/\bnpm_[A-Za-z0-9]{30,}/g, '[REDACTED TOKEN]'],
      [/\bhf_[A-Za-z0-9]{30,}/g, '[REDACTED TOKEN]'],
      [/\bxapp-[A-Za-z0-9-]{10,}/g, '[REDACTED TOKEN]'],
      [/\bxox[a-z0-9]*-[A-Za-z0-9-]{10,}/gi, '[REDACTED TOKEN]'],
      [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}/g, '[REDACTED TOKEN]'],
      [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED TOKEN]'],
      // Anchored to the start of a base64url run (one attempt per run) with a bounded header segment.
      [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,16384}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED JWT]'],
    ];
  }

  /** Scrub free text (commands, messages, stringified results). */
  scrub(value: string): string {
    if (typeof value !== 'string') return '';
    if (!value) return value;
    let text = this.containers.redact(value);
    for (const [pattern, replacement] of this.structuralRules) text = text.replace(pattern, replacement);
    text = this.commands.redact(text);
    text = this.elements.redact(text);
    text = text.replace(this.lineSecretAssignment, (match, indent: string, key: string, separator: string, raw: string,
      newline?: string, nextIndent?: string, nextValue?: string) => {
      if (!this.keys.isSecret(key) || (LogSecretScrubber.isHarmlessText(raw.replace(LogSecretScrubber.SCHEME, '')) && nextValue === undefined)
        || this.keys.isPublicCount(key, raw)) return match;
      if (nextValue !== undefined) return `${ indent }${ key }${ separator }${ raw.trim() ? LogSecretScrubber.MARK : '' }${ newline }${ nextIndent }${ LogSecretScrubber.MARK }`;
      return `${ indent }${ key }${ separator }${ LogSecretScrubber.MARK }`;
    });
    text = text.replace(this.flag, (match, lead: string, flag: string, separator: string, flagValue: string) => (
      /-stdin$/i.test(flag) || !this.keys.isSecret(flag.replace(/^--?/, '')) || LogSecretScrubber.isHarmlessText(flagValue.replace(/^["']|["']$/g, ''))
        ? match
        : `${ lead }${ flag }${ separator }${ LogSecretScrubber.MARK }`
    ));
    text = text.replace(this.mysqlPassword, (_match, lead: string, flag: string) => `${ lead }${ flag }${ LogSecretScrubber.MARK }`);
    text = this.assignments.redact(text);
    for (const [pattern, replacement] of this.prefixRules) text = text.replace(pattern, replacement);
    return text;
  }

  /** True when an object key names a credential (`GITHUB_TOKEN`, `accessToken`, `apikey`, `client_secret`). */
  isSecretKey(key: string): boolean {
    return this.keys.isSecret(key);
  }

  /**
   * Structurally redact a parsed value: any value under a credential-named key becomes
   * `[REDACTED]`, and every remaining string is text-scrubbed. Returns a new value.
   */
  redact(value: unknown): unknown {
    return this.redactAt(value, 0, new WeakSet<object>());
  }

  /** Structurally redact, stringify (pretty when `indent` is given), then text-scrub. */
  stringify(value: unknown, indent?: number): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return this.scrub(value);
    const redacted = this.redact(value);
    let text: string;
    try { text = JSON.stringify(redacted, null, indent) ?? String(redacted) } catch { text = String(redacted) }
    return this.scrub(text);
  }

  private static isHarmlessText(value: string): boolean {
    return !value.trim() || LogSecretScrubber.HARMLESS_VALUE.test(value.trim());
  }

  private redactAt(value: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (typeof value === 'string') return this.scrub(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth >= LogSecretScrubber.MAX_DEPTH || seen.has(value)) return LogSecretScrubber.MARK;
    seen.add(value);
    if (Array.isArray(value)) return value.map(item => this.redactAt(item, depth + 1, seen));
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = this.keys.isSecret(key) && !this.isHarmlessStructured(item) && !(typeof item === 'number' && this.keys.isPublicCount(key, item))
        ? LogSecretScrubber.MARK
        : this.redactAt(item, depth + 1, seen);
    }
    return output;
  }

  private isHarmlessStructured(value: unknown): boolean {
    if (value === null || value === undefined || typeof value === 'boolean') return true;
    return typeof value === 'string' && LogSecretScrubber.isHarmlessText(value);
  }
}
