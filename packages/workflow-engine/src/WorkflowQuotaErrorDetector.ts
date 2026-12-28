// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FailureMessageSanitizer } from './FailureMessageSanitizer.js';

export type WorkflowQuotaErrorKind = 'quota' | 'rate_limit' | 'agent_error';

/** Why an LLM-produced step output (or job metadata) was judged a provider quota / error banner. */
export interface WorkflowQuotaErrorMatch {
  /** Provider the banner came from, or `unknown` for generic banners. */
  provider:           string;
  kind:               WorkflowQuotaErrorKind;
  /** Which rule matched (stable identifier, useful in logs and tests). */
  rule:               string;
  /** Seconds until the quota resets, when the banner says so. */
  retryAfterSeconds?: number;
  /** The reset duration as written (e.g. `76h50m34s`). */
  resetLabel?:        string;
  /** Redacted, bounded excerpt of the banner. */
  excerpt:            string;
}

/** Parsed reset duration from a banner like `Resets in 76h50m34s`. */
export interface QuotaResetDuration {
  seconds: number;
  label:   string;
}

/** Value object carrying a detected quota failure as an Error for runtimes that throw. */
export class WorkflowQuotaError extends Error {
  readonly match:     WorkflowQuotaErrorMatch;
  readonly nodeId?:   string;
  readonly nodeLabel: string;

  constructor(nodeLabel: string, match: WorkflowQuotaErrorMatch, nodeId?: string) {
    super(WorkflowQuotaError.describe(nodeLabel, match));
    this.name = 'WorkflowQuotaError';
    this.match = match;
    this.nodeId = nodeId;
    this.nodeLabel = nodeLabel;
  }

  private static describe(nodeLabel: string, match: WorkflowQuotaErrorMatch): string {
    const what = match.kind === 'agent_error' ? 'the agent reported an error' : 'provider quota/rate limit reached';
    const details = [match.provider !== 'unknown' ? match.provider : '']
      .concat(match.resetLabel
        ? [`resets in ${ match.resetLabel }${ match.retryAfterSeconds !== undefined ? ` (${ match.retryAfterSeconds }s)` : '' }`]
        : [])
      .filter(Boolean)
      .join('; ');

    return `Node "${ nodeLabel }" failed: ${ what }${ details ? ` (${ details })` : '' }: ${ match.excerpt }`;
  }
}

interface BannerRule {
  rule:     string;
  provider: string;
  kind:     WorkflowQuotaErrorKind;
  pattern:  RegExp;
}

/**
 * Detects provider quota / rate-limit banners that an LLM step returned as if
 * they were a real answer (e.g. `⚠ Individual quota reached. … Resets in 76h50m34s.`).
 *
 * Precision rules (PLAN.md must-fix 2):
 * - Provider-specific banners trigger on their own, but only at the very start
 *   of the message (after an optional warning symbol) and only for short
 *   messages, so a report that quotes a banner mid-text stays green.
 * - Generic phrases (rate limit / too many requests / usage limit / limit
 *   reached / quota exceeded) trigger only when the phrase OPENS the message
 *   (after warning symbols, an optional HTTP 429 and an optional known
 *   provider name such as `Claude is` / `OpenAI API`), the WHOLE message is
 *   one paragraph of at most 300 characters, the phrase is not negated
 *   (`not`, `no`, `isn't`, `under`, `never` just before it, or `not` /
 *   `never` / `isn't` right after it), AND it carries a provider cue
 *   (upgrade, try again in, resets, retry-after, or a provider name).
 * - A message opening with `Agent error:` is a terminal run error (mirrors
 *   Desktop's isTerminalRunError prefix rule).
 * - Structured job/launcher metadata is checked by `detectEnvelope`, which
 *   callers apply only to job metadata, never to a contract output payload.
 *
 * Only call `detect` on LLM-produced text. Deterministic renders (response
 * nodes without `respondWithAgent`), tool outputs and human input must never
 * be screened.
 */
export class WorkflowQuotaErrorDetector {
  /** Copied from pkg/sulla-desktop/agent/workflow/agentNodeError.ts (AGENT_ERROR_MESSAGE_PREFIX). */
  static readonly AGENT_ERROR_MESSAGE_PREFIX = '⚠️ I encountered an error and couldn\'t complete the request';
  /** Mirrors pkg/sulla-desktop/agent/workflow/agentNodeError.ts isTerminalRunError (case-sensitive prefix). */
  static readonly TERMINAL_RUN_ERROR_PREFIX = 'Agent error:';

  private static readonly LEADING_SYMBOLS = /^(?:[\s>*_`]|⚠️?|❌|❗|🚨|🛑|error:|warning:)+/iu;
  private static readonly PROVIDER_BANNER_MAX_CHARS = 600;
  private static readonly GENERIC_MAX_CHARS = 300;

  private static readonly PROVIDER_BANNERS: readonly BannerRule[] = [
    {
      rule: 'antigravity_quota', provider: 'Google Antigravity', kind: 'quota',
      pattern: /^(?:individual|team|workspace)\s+quota\s+(?:reached|exceeded)\b/i,
    },
    {
      rule: 'codex_usage_limit', provider: 'Codex', kind: 'quota',
      pattern: /^(?:you(?:'|’)?ve|you\s+have)\s+hit\s+your\s+usage\s+limit\b/i,
    },
    {
      rule: 'claude_limit_resets', provider: 'Claude', kind: 'quota',
      pattern: /^(?:you(?:'|’)?ve|you\s+have)\s+reached\s+your\s+(?:[\w-]+\s+)?limit\b[\s\S]{0,240}?\bresets?\b/i,
    },
    {
      // Claude Code: `You've hit your limit · resets 3pm (America/Los_Angeles)`.
      rule: 'claude_hit_limit', provider: 'Claude', kind: 'quota',
      pattern: /^(?:you(?:'|’)?ve|you\s+have)\s+hit\s+your\s+(?:[\w-]+\s+)?limit\b/i,
    },
    {
      // Desktop UsageLimitReached (languagemodels/failures/index.ts) — plan does not include the model.
      rule: 'codex_not_included', provider: 'Codex', kind: 'quota',
      pattern: /^codex\s+(?:isn(?:'|’)?t|is\s+not)\s+included\s+in\s+the\s+connected\s+chatgpt\s+account(?:'|’)s\s+plan\b/i,
    },
    {
      rule: 'claude_not_included', provider: 'Claude', kind: 'quota',
      pattern: /^claude\s+(?:isn(?:'|’)?t|is\s+not)\s+included\s+in\s+the\s+connected\s+claude\s+account(?:'|’)s\s+plan\b/i,
    },
    {
      // Desktop UsageLimitReached: `Codex usage limit reached on the connected ChatGPT account; resets in 2h.`
      rule: 'codex_usage_limit_reached', provider: 'Codex', kind: 'quota',
      pattern: /^codex\s+usage\s+limit\s+reached\s+on\s+the\s+connected\s+chatgpt\s+account\b/i,
    },
    {
      rule: 'claude_usage_limit_reached', provider: 'Claude', kind: 'quota',
      pattern: /^claude\s+usage\s+limit\s+reached\s+on\s+the\s+connected\s+claude\s+account\b/i,
    },
  ];

  private static readonly GENERIC_BANNERS: readonly BannerRule[] = [
    { rule: 'generic_rate_limit', provider: 'unknown', kind: 'rate_limit', pattern: /\brate[\s-]?limit(?:ed|s)?\b/i },
    { rule: 'generic_too_many_requests', provider: 'unknown', kind: 'rate_limit', pattern: /\btoo\s+many\s+requests\b/i },
    { rule: 'generic_usage_limit', provider: 'unknown', kind: 'quota', pattern: /\busage\s+limit\b/i },
    { rule: 'generic_limit_reached', provider: 'unknown', kind: 'quota', pattern: /\blimit\s+(?:reached|exceeded)\b/i },
    { rule: 'generic_quota', provider: 'unknown', kind: 'quota', pattern: /\bquota\s+(?:reached|exceeded|exhausted)\b/i },
  ];

  /**
   * What may precede a generic phrase at the start of the message: an HTTP
   * 429 and/or a known provider name (`Claude is rate limited`, `OpenAI API
   * rate limit reached`). Anything else (e.g. `GitHub API rate limit: …`)
   * means the phrase is not the opening of a banner.
   */
  private static readonly GENERIC_PREFIX =
    /^(?:429\s*[:\-–—]?\s*)?(?:(?:google\s+)?(?:antigravity|codex|openai|chatgpt|claude|anthropic|gemini|opencode|grok|xai|mistral|openrouter)(?:\s+api)?(?:\s+(?:is|has|was))?\s*[:\-–—]?\s+)?/i;

  private static readonly NEGATION_BEFORE = /\b(?:not|no|isn(?:'|’)?t|under|never)\b/i;
  private static readonly NEGATION_AFTER = /^\s*(?:not|never|isn(?:'|’)?t|is\s+not|wasn(?:'|’)?t|was\s+not)\b/i;
  private static readonly NEGATION_WINDOW_TOKENS = 3;

  private static readonly PROVIDER_CUE = /\bupgrade\b|\btry\s+again\s+(?:in|after|later)\b|\bresets?\b|\bretry[\s-]after\b/i;

  private static readonly PROVIDER_NAMES: readonly { provider: string; pattern: RegExp }[] = [
    { provider: 'Google Antigravity', pattern: /\bantigravity\b/i },
    { provider: 'Codex', pattern: /\bcodex\b/i },
    { provider: 'OpenAI', pattern: /\b(?:openai|chatgpt)\b/i },
    { provider: 'Claude', pattern: /\b(?:claude|anthropic)\b/i },
    { provider: 'Gemini', pattern: /\bgemini\b/i },
    { provider: 'OpenCode', pattern: /\bopencode\b/i },
    { provider: 'xAI', pattern: /\b(?:grok|xai)\b/i },
    { provider: 'Mistral', pattern: /\bmistral\b/i },
    { provider: 'OpenRouter', pattern: /\bopenrouter\b/i },
  ];

  private static readonly QUOTA_CODES = new Set([
    'quota_exceeded',
    'insufficient_quota',
    'usage_limit_reached',
    'usage_not_included',
    'rate_limit_exceeded',
    'rate_limit_error',
    'rate_limited',
    'provider_quota_wait',
    'quota_park',
    'quota_wait',
  ]);

  private static readonly ENVELOPE_FAILURE_STATUSES = new Set(['parked', 'blocked', 'failed', 'error']);

  private static readonly THIN_WRAPPER_KEYS = ['output', 'text', 'response', 'content', 'message', 'result'] as const;

  constructor(private readonly sanitizer: FailureMessageSanitizer = new FailureMessageSanitizer(300)) {}

  /**
   * Screen one LLM-produced step output. Accepts a string, or a thin wrapper
   * whose only field is the text (`{ output }`, `{ text }`, `{ content: [{ type: 'text', text }] }`…).
   * Multi-field objects (contract payloads, domain JSON) are never scanned.
   */
  detect(output: unknown): WorkflowQuotaErrorMatch | undefined {
    const text = this.textOf(output);
    if (text === undefined) return undefined;

    return this.detectText(text);
  }

  /**
   * Screen structured launcher / job metadata (e.g. a FleetJobView, a spawn
   * result, AgentNode metadata). Callers must apply this ONLY to job metadata,
   * never to the contract output a sub-agent returned.
   */
  detectEnvelope(metadata: unknown): WorkflowQuotaErrorMatch | undefined {
    if (!this.isRecord(metadata)) return undefined;

    const records: Record<string, unknown>[] = [metadata];
    for (const key of ['job', 'metadata', 'quotaWait', 'error'] as const) {
      const nested = metadata[key];
      if (this.isRecord(nested)) records.push(nested);
    }
    if (Array.isArray(metadata.tasks)) {
      for (const task of metadata.tasks) {
        if (this.isRecord(task)) records.push(task);
      }
    }

    for (const record of records) {
      const match = this.detectEnvelopeRecord(record);
      if (match) return match;
    }

    return undefined;
  }

  /** Parse a reset duration (`Resets in 76h50m34s`, `try again in 2d 3h`, `retry-after: 30`) into seconds. */
  parseResetDuration(text: string): QuotaResetDuration | undefined {
    const compound = /\b(?:resets?|try\s+again|retry)\s+(?:in|after)\s+((?:\d+\s*(?:d|h|m|s|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)(?![a-z])[\s,]*(?:and\s+)?)+)/i.exec(text);
    if (compound) {
      const seconds = this.durationSeconds(compound[1]);
      if (seconds !== undefined) return { seconds, label: compound[1].trim().replace(/[\s,]+$/, '') };
    }

    const retryAfter = /\bretry[\s-]after\s*[:=]?\s*(\d+)\b(?!\s*[dhm])/i.exec(text);
    if (retryAfter) return { seconds: Number(retryAfter[1]), label: `${ retryAfter[1] }s` };

    return undefined;
  }

  private detectText(raw: string): WorkflowQuotaErrorMatch | undefined {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;

    if (trimmed.startsWith(WorkflowQuotaErrorDetector.AGENT_ERROR_MESSAGE_PREFIX) ||
        trimmed.startsWith(WorkflowQuotaErrorDetector.AGENT_ERROR_MESSAGE_PREFIX.replace('⚠️ ', ''))) {
      return this.match({ rule: 'agent_error_prefix', provider: 'unknown', kind: 'agent_error', pattern: /^/ }, trimmed);
    }

    if (trimmed.startsWith(WorkflowQuotaErrorDetector.TERMINAL_RUN_ERROR_PREFIX)) {
      return this.match({ rule: 'agent_terminal_run_error', provider: 'unknown', kind: 'agent_error', pattern: /^/ }, trimmed);
    }

    const body = trimmed.replace(WorkflowQuotaErrorDetector.LEADING_SYMBOLS, '').trim();

    if (body.length <= WorkflowQuotaErrorDetector.PROVIDER_BANNER_MAX_CHARS) {
      const specific = WorkflowQuotaErrorDetector.PROVIDER_BANNERS.find(rule => rule.pattern.test(body));
      if (specific) return this.match(specific, trimmed);
    }

    return this.detectGeneric(body, trimmed);
  }

  /**
   * Generic phrases are only a banner when they open a short, single-paragraph
   * message, are not negated, and carry a provider cue or provider name.
   */
  private detectGeneric(body: string, trimmed: string): WorkflowQuotaErrorMatch | undefined {
    if (trimmed.length > WorkflowQuotaErrorDetector.GENERIC_MAX_CHARS || /\n\s*\n/.test(trimmed)) return undefined;

    const prefix = WorkflowQuotaErrorDetector.GENERIC_PREFIX.exec(body)?.[0] ?? '';
    const rest = body.slice(prefix.length);
    if (this.negatedBefore(prefix)) return undefined;

    const generic = WorkflowQuotaErrorDetector.GENERIC_BANNERS.find((rule) => {
      const found = rule.pattern.exec(rest);

      return found !== null && found.index === 0 &&
        !WorkflowQuotaErrorDetector.NEGATION_AFTER.test(rest.slice(found[0].length));
    });
    if (!generic) return undefined;

    const named = WorkflowQuotaErrorDetector.PROVIDER_NAMES.find(entry => entry.pattern.test(trimmed));
    if (!named && !WorkflowQuotaErrorDetector.PROVIDER_CUE.test(trimmed)) return undefined;

    return this.match({ ...generic, provider: named?.provider ?? generic.provider }, trimmed);
  }

  /** True when one of the last few tokens before the phrase is a negation. */
  private negatedBefore(before: string): boolean {
    const tokens = before.trim().split(/\s+/).filter(Boolean);
    const window = tokens.slice(-WorkflowQuotaErrorDetector.NEGATION_WINDOW_TOKENS).join(' ');

    return window !== '' && WorkflowQuotaErrorDetector.NEGATION_BEFORE.test(window);
  }

  private detectEnvelopeRecord(record: Record<string, unknown>): WorkflowQuotaErrorMatch | undefined {
    if (record.providerQuotaWaitActive === true) {
      return this.envelopeMatch('provider_quota_wait_active', record);
    }

    const code = this.quotaCode(record);
    if (!code) return undefined;

    const status = typeof record.status === 'string' ? record.status.toLowerCase() : undefined;
    const lifecycle = typeof record.lifecycleStatus === 'string' ? record.lifecycleStatus.toLowerCase() : undefined;
    const statusFailed = (status && WorkflowQuotaErrorDetector.ENVELOPE_FAILURE_STATUSES.has(status)) ||
      (lifecycle && WorkflowQuotaErrorDetector.ENVELOPE_FAILURE_STATUSES.has(lifecycle));
    // A bare quota code inside an error object is itself a failure report.
    const isErrorObject = !('status' in record) && !('lifecycleStatus' in record);

    return statusFailed || isErrorObject ? this.envelopeMatch(`envelope_${ code }`, record) : undefined;
  }

  private quotaCode(record: Record<string, unknown>): string | undefined {
    const candidates: unknown[] = [record.code, record.errorCode, record.error_code, record.type, record.kind, record.reason, record.parkReason];
    const error = record.error;
    if (this.isRecord(error)) {
      candidates.push(error.code, error.type, error.kind);
    } else {
      candidates.push(error);
    }

    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue;
      const normalized = candidate.trim().toLowerCase();
      if (WorkflowQuotaErrorDetector.QUOTA_CODES.has(normalized)) return normalized;
    }

    return undefined;
  }

  private envelopeMatch(rule: string, record: Record<string, unknown>): WorkflowQuotaErrorMatch {
    const text = [record.message, record.error, record.summary]
      .map(value => (this.isRecord(value) ? value.message : value))
      .find((value): value is string => typeof value === 'string' && value.trim().length > 0) ?? rule;
    const named = WorkflowQuotaErrorDetector.PROVIDER_NAMES.find(entry => entry.pattern.test(`${ record.provider ?? '' } ${ text }`));
    const reset = this.parseResetDuration(text);
    const retryAfter = typeof record.retryAfterSeconds === 'number' && Number.isFinite(record.retryAfterSeconds)
      ? record.retryAfterSeconds
      : reset?.seconds;

    return {
      provider: named?.provider ?? (typeof record.provider === 'string' && record.provider ? record.provider : 'unknown'),
      kind:     /rate/.test(rule) ? 'rate_limit' : 'quota',
      rule,
      ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
      ...(reset ? { resetLabel: reset.label } : {}),
      excerpt:  this.sanitizer.sanitize(text),
    };
  }

  private match(rule: BannerRule, text: string): WorkflowQuotaErrorMatch {
    const reset = this.parseResetDuration(text);

    return {
      provider: rule.provider,
      kind:     rule.kind,
      rule:     rule.rule,
      ...(reset ? { retryAfterSeconds: reset.seconds, resetLabel: reset.label } : {}),
      excerpt:  this.sanitizer.sanitize(text),
    };
  }

  private durationSeconds(text: string): number | undefined {
    const units: Record<string, number> = { d: 86_400, h: 3_600, m: 60, s: 1 };
    let total = 0;
    let matched = false;
    for (const part of text.matchAll(/(\d+)\s*(d|h|m|s|days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)(?![a-z])/gi)) {
      const unit = part[2].toLowerCase();
      const key = unit.startsWith('d') ? 'd' : unit.startsWith('h') ? 'h' : unit.startsWith('m') ? 'm' : 's';
      total += Number(part[1]) * units[key];
      matched = true;
    }

    return matched ? total : undefined;
  }

  private textOf(output: unknown): string | undefined {
    if (typeof output === 'string') return output;
    if (!this.isRecord(output)) return undefined;

    const keys = Object.keys(output).filter(key => output[key] !== undefined && output[key] !== null);
    if (keys.length !== 1) return undefined;
    const key = keys[0];
    if (!(WorkflowQuotaErrorDetector.THIN_WRAPPER_KEYS as readonly string[]).includes(key)) return undefined;

    const value = output[key];
    if (typeof value === 'string') return value;
    if (key === 'content' && Array.isArray(value) && value.length === 1) {
      const part: unknown = value[0];
      if (this.isRecord(part) && typeof part.text === 'string') return part.text;
    }

    return undefined;
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
}
