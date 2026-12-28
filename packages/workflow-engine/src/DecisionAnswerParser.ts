// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Parses an agent's answer to a condition / loop decision strictly. Anything
 * that is not a clear answer (a quota banner, an apology, a duration like
 * `76h50m34s`) is rejected so the walker fails the run instead of silently
 * taking the false branch or looping 765034 times.
 */
export class DecisionAnswerParser {
  private static readonly TRUE_WORDS = new Set(['true', 'yes']);
  private static readonly FALSE_WORDS = new Set(['false', 'no']);
  private static readonly WRAPPING = /^[\s"'`*_.:!()[\]-]+|[\s"'`*_.:!()[\]-]+$/g;
  private static readonly MAX_ITERATION_ANSWER_CHARS = 80;
  private static readonly LEADING_VERDICT = /^(true|false|yes|no)(?:[ \t]*(?:[—–:,;!]|\.(?!\w)|-(?!\w))|[ \t]*\r?\n|\s+because\b)/;

  constructor(private readonly maxIterations = 1000) {}

  /** `true` / `false` for a clear yes/true or no/false answer; undefined otherwise. */
  parseBoolean(answer: string): boolean | undefined {
    const normalized = String(answer ?? '').toLowerCase().replace(DecisionAnswerParser.WRAPPING, '');
    if (DecisionAnswerParser.TRUE_WORDS.has(normalized)) return true;
    if (DecisionAnswerParser.FALSE_WORDS.has(normalized)) return false;

    // Allow a justification after a leading verdict ("false — nothing new",
    // "true\nThe repo changed", "Yes, because …"), but only when the verdict
    // word is followed by a newline, punctuation or ` because` — so prose like
    // "No new items" or "no-op" is never read as a verdict.
    const leading = DecisionAnswerParser.LEADING_VERDICT.exec(normalized);
    if (leading) return DecisionAnswerParser.TRUE_WORDS.has(leading[1]);

    return undefined;
  }

  /**
   * The iteration count in a short answer containing exactly one standalone
   * integer (`3`, `Run 5 iterations.`); undefined for anything else, including
   * durations (`76h50m34s`), decimals, clock times or out-of-range counts.
   */
  parseIterationCount(answer: string): number | undefined {
    const text = String(answer ?? '').trim();
    if (!text || text.length > DecisionAnswerParser.MAX_ITERATION_ANSWER_CHARS) return undefined;

    const integers = text.match(/(?<![\w.:/-])\d+(?![\w:/]|[.,]\d)/g) ?? [];
    if (integers.length !== 1) return undefined;

    const count = Number(integers[0]);
    if (!Number.isSafeInteger(count) || count < 0 || count > this.maxIterations) return undefined;

    return count;
  }
}
