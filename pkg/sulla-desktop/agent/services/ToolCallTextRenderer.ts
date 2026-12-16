// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ToolCallTextLimits {
  argsChars:   number;
  resultChars: number;
  valueChars:  number;
}

export const DEFAULT_TOOL_CALL_TEXT_LIMITS: ToolCallTextLimits = Object.freeze({
  argsChars:   900,
  resultChars: 700,
  valueChars:  400,
});

/**
 * Renders stored tool-call arguments and results as plain readable text:
 * JSON is unescaped (string values printed as-is, one `key: value` per line),
 * long text is cut with a clear "[truncated]" marker, and base64 / image data
 * is summarised instead of dumped.
 */
export class ToolCallTextRenderer {
  private static readonly DATA_URL = /data:[\w.+/-]+;base64,[A-Za-z0-9+/=\s]{40,}/g;
  private static readonly BASE64_RUN = /[A-Za-z0-9+/]{200,}={0,2}/g;

  constructor(private readonly limits: ToolCallTextLimits = DEFAULT_TOOL_CALL_TEXT_LIMITS) {}

  /** `text` is the SQL-trimmed JSON text; `fullLength` the stored length. */
  args(text: string | null, fullLength: number): string {
    if (text === null || text === '' || text === 'null') return '(none)';
    const complete = fullLength <= text.length;
    const parsed = complete ? this.parseNested(text) : undefined;
    const rendered = parsed !== undefined ? this.value(parsed) : this.unescape(text);
    return this.cut(this.summariseBinary(rendered), this.limits.argsChars, Math.max(fullLength, text.length), !complete);
  }

  /** `text` is the SQL-trimmed result text (strings already unwrapped). */
  result(text: string | null, fullLength: number): string {
    if (text === null) return '';
    const complete = fullLength <= text.length;
    const parsed = complete ? this.parse(text) : undefined;
    const rendered = parsed !== undefined ? this.resultValue(parsed) : this.unescape(text);
    return this.cut(this.summariseBinary(rendered), this.limits.resultChars, Math.max(fullLength, text.length), !complete);
  }

  /** One-line text for snippets and titles. */
  line(text: string | null | undefined, max: number): string {
    const flat = this.summariseBinary(String(text ?? '')).replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${ flat.slice(0, max) }…` : flat;
  }

  private resultValue(value: unknown): string {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      for (const key of ['responseString', 'output', 'result', 'content', 'text', 'stdout']) {
        const inner = record[key];
        if (typeof inner === 'string' && inner.trim()) {
          const error = typeof record.error === 'string' && record.error.trim() ? `error: ${ record.error }\n` : '';
          return `${ error }${ inner }`;
        }
      }
    }
    if (Array.isArray(value) && value.every(item => item && typeof item === 'object')) {
      const texts = value.map((item: any) => (typeof item.text === 'string' ? item.text : item.type === 'image' ? '[image]' : null)).filter(Boolean);
      if (texts.length) return texts.join('\n');
    }
    return this.value(value);
  }

  private value(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value === null || value === undefined) return '';
    if (Array.isArray(value)) return value.map(item => this.inline(item)).join('\n');
    if (typeof value === 'object') {
      return Object.entries(value as Record<string, unknown>)
        .map(([key, inner]) => {
          const text = this.inline(inner);
          return text.includes('\n') ? `${ key }:\n${ this.indent(text) }` : `${ key }: ${ text }`;
        })
        .join('\n');
    }
    return String(value);
  }

  private inline(value: unknown): string {
    if (typeof value === 'string') return this.cut(value, this.limits.valueChars, value.length, false);
    let text: string;
    try { text = JSON.stringify(value) ?? String(value) } catch { text = String(value) }
    return this.cut(text, this.limits.valueChars, text.length, false);
  }

  /** JSON whose value is itself a JSON string (OpenAI-style `arguments`) is parsed twice. */
  private parseNested(text: string): unknown {
    const parsed = this.parse(text);
    if (typeof parsed === 'string') {
      const inner = this.parse(parsed);
      if (inner && typeof inner === 'object') return inner;
    }
    return parsed;
  }

  private parse(text: string): unknown {
    const trimmed = text.trim();
    if (!/^[[{"]/.test(trimmed)) return undefined;
    try { return JSON.parse(trimmed) } catch { return undefined }
  }

  /** Best-effort unescape of JSON text that could not be parsed (it was cut in SQL). */
  private unescape(text: string): string {
    const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/' };
    return text.replace(/\\([ntr"\\/])/g, (_match, character: string) => escapes[character] ?? character);
  }

  private summariseBinary(text: string): string {
    return text
      .replace(ToolCallTextRenderer.DATA_URL, match => `[base64 data, ${ match.length } chars]`)
      .replace(ToolCallTextRenderer.BASE64_RUN, match => (this.looksLikeBase64(match) ? `[base64 data, ${ match.length } chars]` : match));
  }

  /** Real base64 mixes upper case, lower case and digits; a run of one repeated letter is just text. */
  private looksLikeBase64(run: string): boolean {
    return /[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run) && new Set(run).size > 16;
  }

  /** Cuts at `max`; `alreadyCut` means SQL returned only the start of a longer stored value. */
  private cut(text: string, max: number, storedLength: number, alreadyCut: boolean): string {
    const clean = text.replace(/\s+$/g, '');
    if (clean.length <= max && !alreadyCut) return clean;
    const total = alreadyCut ? storedLength : clean.length;
    return `${ clean.slice(0, max) }… [truncated, ${ total.toLocaleString('en-US') } chars total]`;
  }

  private indent(text: string): string {
    return text.split('\n').map(line => `  ${ line }`).join('\n');
  }
}
