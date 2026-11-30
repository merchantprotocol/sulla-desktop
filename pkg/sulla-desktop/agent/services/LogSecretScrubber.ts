// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Read-time credential scrubber for conversation logs, tool inputs/results, and saved task text.
 *
 * Logs are not scrubbed when written, so every reader that shows log content to a person or
 * another agent must pass it through here. It errs toward over-redaction: a false positive
 * hides a harmless value, a false negative shows a credential.
 */
export class LogSecretScrubber {
  static readonly MARK = '[REDACTED]';
  private static readonly KEYWORD = '(?:password|passwd|passphrase|pwd|token|secret|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|session|cookie|auth)';
  private static readonly NAME_CHARS = '[A-Za-z0-9_.-]';
  private static readonly SECRET_KEY = new RegExp(LogSecretScrubber.KEYWORD, 'i');
  /** Names that contain a keyword but hold counts or public metadata, never a credential. */
  private static readonly PUBLIC_KEY = /(?:tokens|token_?(?:count|usage|type|limit|budget)s?|^author(?:s|_?names?|_?emails?|ed|ity)?)$/i;
  private static readonly SCHEME = /^(?:bearer|basic|token|digest|negotiate)\s+/i;
  private static readonly HARMLESS_VALUE = /^(?:null|undefined|true|false|none|\[REDACTED[^\]]*\]?)$/i;
  private static readonly MAX_DEPTH = 64;

  private readonly assignment: RegExp;
  private readonly flag: RegExp;
  /** Rules that must run before name=value matching (multi-line or multi-pair values). */
  private readonly structuralRules: Array<[RegExp, string]>;
  /** Known credential shapes, applied last so they catch values with no telling name. */
  private readonly prefixRules: Array<[RegExp, string]>;

  constructor() {
    const name = `${ LogSecretScrubber.NAME_CHARS }*${ LogSecretScrubber.KEYWORD }${ LogSecretScrubber.NAME_CHARS }*`;
    // prefix · opening quote (optionally escaped) · name · closing quote + separator · value
    this.assignment = new RegExp(
      `(^|[^A-Za-z0-9_.-])(\\\\?["']?)(${ name })(\\\\?["']?[ \\t]*[:=][ \\t]*)` +
      `(?:"((?:[^"\\\\\\r\\n]|\\\\.)*)"|\\\\"(.*?)\\\\"|'([^'\\r\\n]*)'|((?:(?:bearer|basic|token|digest|negotiate)[ \\t]+)?[^\\s,;&)}\\]"'<>]+))`,
      'gi',
    );
    this.flag = new RegExp(`(^|\\s)(--?${ LogSecretScrubber.NAME_CHARS }*(?:password|passwd|passphrase|token|secret|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|auth)${ LogSecretScrubber.NAME_CHARS }*)(=|[ \\t]+)(?!-)("[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s"']+)`, 'gi');
    this.structuralRules = [
      [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi, '[REDACTED PRIVATE KEY]'],
      [/\b([a-z][a-z0-9+.-]*:\/\/)[^/@\s:]+:[^/@\s]+@/gi, '$1[REDACTED]@'],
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
      [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED JWT]'],
    ];
  }

  /** Scrub free text (commands, messages, stringified results). */
  scrub(value: string): string {
    if (typeof value !== 'string') return '';
    if (!value) return value;
    let text = value;
    for (const [pattern, replacement] of this.structuralRules) text = text.replace(pattern, replacement);
    text = text.replace(this.flag, (match, lead: string, flag: string, separator: string, flagValue: string) => (
      /-stdin$/i.test(flag) || this.isHarmless(flagValue.replace(/^["']|["']$/g, '')) ? match : `${ lead }${ flag }${ separator }${ LogSecretScrubber.MARK }`
    ));
    text = text.replace(this.assignment, (match, lead: string, open: string, key: string, separator: string,
      quoted?: string, escapedQuoted?: string, singleQuoted?: string, bare?: string) => {
      if (this.isPublicKey(key)) return match;
      const raw = quoted ?? escapedQuoted ?? singleQuoted ?? bare ?? '';
      if (this.isHarmless(raw.replace(LogSecretScrubber.SCHEME, ''))) return match;
      const head = `${ lead }${ open }${ key }${ separator }`;
      if (quoted !== undefined) return `${ head }"${ LogSecretScrubber.MARK }"`;
      if (escapedQuoted !== undefined) return `${ head }\\"${ LogSecretScrubber.MARK }\\"`;
      if (singleQuoted !== undefined) return `${ head }'${ LogSecretScrubber.MARK }'`;
      return `${ head }${ LogSecretScrubber.MARK }`;
    });
    for (const [pattern, replacement] of this.prefixRules) text = text.replace(pattern, replacement);
    return text;
  }

  /** True when an object key names a credential (`GITHUB_TOKEN`, `accessToken`, `client_secret`). */
  isSecretKey(key: string): boolean {
    return LogSecretScrubber.SECRET_KEY.test(key) && !this.isPublicKey(key);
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

  private redactAt(value: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (typeof value === 'string') return this.scrub(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth >= LogSecretScrubber.MAX_DEPTH || seen.has(value)) return LogSecretScrubber.MARK;
    seen.add(value);
    if (Array.isArray(value)) return value.map(item => this.redactAt(item, depth + 1, seen));
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = this.isSecretKey(key) && !this.isHarmlessStructured(item)
        ? LogSecretScrubber.MARK
        : this.redactAt(item, depth + 1, seen);
    }
    return output;
  }

  private isHarmlessStructured(value: unknown): boolean {
    if (value === null || value === undefined || typeof value === 'boolean') return true;
    return typeof value === 'string' && this.isHarmless(value);
  }

  private isHarmless(value: string): boolean {
    return !value.trim() || LogSecretScrubber.HARMLESS_VALUE.test(value.trim());
  }

  private isPublicKey(key: string): boolean {
    return LogSecretScrubber.PUBLIC_KEY.test(key);
  }
}
