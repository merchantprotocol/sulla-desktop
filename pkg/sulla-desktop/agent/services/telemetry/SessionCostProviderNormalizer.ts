// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Normalizes provider identifiers, infers canonical providers from model prefixes
 * when `llm_call` response rows omit `provider`, identifies CLI providers subject
 * to `cli_event` deduplication, and filters synthetic/generic model placeholders.
 */
export class SessionCostProviderNormalizer {
  private static readonly PROVIDER_ALIASES: Readonly<Record<string, string>> = Object.freeze({
    'claude code':       'claude-code',
    claudecode:          'claude-code',
    'claude-code':       'claude-code',
    claude_code:         'claude-code',
    'openai codex':      'codex',
    codex:               'codex',
    'codex-cli':         'codex',
    codex_cli:           'codex',
    'google antigravity':'antigravity',
    antigravity:         'antigravity',
    'antigravity-cli':   'antigravity',
    'open code':         'opencode',
    opencode:            'opencode',
    'open-code':         'opencode',
    'cursor agent':      'cursor',
    cursor:              'cursor',
    'cursor-agent':      'cursor',
    grok:                'grok',
    'grok (xai)':        'grok',
    xai:                 'grok',
    'x.ai':              'grok',
    openai:              'openai',
    'open ai':           'openai',
    'openai api':        'openai',
    'openai-api':        'openai',
    anthropic:           'anthropic',
    'anthropic api':     'anthropic',
    'anthropic-api':     'anthropic',
    google:              'google',
    'google ai':         'google',
    'google api':        'google',
    'google-ai':         'google',
    gemini:              'google',
    kimi:                'kimi',
    'kimi api':          'kimi',
    moonshot:            'kimi',
    deepseek:            'deepseek',
    'deepseek api':      'deepseek',
    nvidia:              'nvidia',
    'nvidia api':        'nvidia',
    alibaba:             'alibaba',
    'alibaba api':       'alibaba',
    cohere:              'cohere',
    'cohere api':        'cohere',
    arcee:               'arcee',
    'arcee api':         'arcee',
    custom:              'custom',
    'custom api':        'custom',
  });

  private static readonly IGNORED_PROVIDERS: ReadonlySet<string> = new Set([
    'unknown',
    'default',
    'auto',
    'none',
    'null',
  ]);

  private static readonly CLI_PROVIDERS: ReadonlySet<string> = new Set([
    'claude-code',
    'codex',
    'antigravity',
    'opencode',
    'cursor',
  ]);

  private static readonly GENERIC_MODEL_PLACEHOLDERS: ReadonlySet<string> = new Set([
    'unknown',
    '(unknown model)',
    'claude-code',
    'codex',
    'antigravity',
    'opencode',
    'cursor',
    'default',
    'auto',
  ]);

  private static readonly GROK_MODEL_RE = /(?:^|[/:])grok/i;
  private static readonly OPENAI_MODEL_RE = /(?:^|[/:])(?:gpt-|o1(?=$|[-_.])|o3(?=$|[-_.])|o4(?=$|[-_.]))/i;
  private static readonly CLAUDE_MODEL_RE = /(?:^|[/:])(?:claude-|haiku(?=$|[-_.])|sonnet(?=$|[-_.])|opus(?=$|[-_.])|fable(?=$|[-_.]))|claude.*(?:haiku|sonnet|opus|fable)/i;
  private static readonly GEMINI_MODEL_RE = /(?:^|[/:])gemini/i;
  private static readonly DEEPSEEK_MODEL_RE = /(?:^|[/:])deepseek/i;
  private static readonly KIMI_MODEL_RE = /(?:^|[/:])kimi/i;

  /** Normalizes a raw provider string to its canonical ID, or `null` if blank/generic. */
  normalizeProvider(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string') return null;
    const collapsed = raw.trim().toLowerCase().replace(/\s+/g, ' ');
    if (collapsed.length === 0 || SessionCostProviderNormalizer.IGNORED_PROVIDERS.has(collapsed)) {
      return null;
    }
    const aliased = SessionCostProviderNormalizer.PROVIDER_ALIASES[collapsed];
    if (aliased) return aliased;
    const normalized = collapsed.replace(/_/g, '-');
    return SessionCostProviderNormalizer.PROVIDER_ALIASES[normalized] ?? normalized;
  }

  /**
   * Infers a canonical provider from a model identifier prefix when neither the
   * response row nor its preceding request row carried a provider.
   */
  inferProviderFromModel(model: string | null | undefined): string | null {
    const usable = this.usableModel(model);
    if (!usable) return null;

    if (SessionCostProviderNormalizer.GROK_MODEL_RE.test(usable)) return 'grok';
    if (SessionCostProviderNormalizer.OPENAI_MODEL_RE.test(usable)) return 'openai';
    if (SessionCostProviderNormalizer.CLAUDE_MODEL_RE.test(usable)) return 'claude-code';
    if (SessionCostProviderNormalizer.GEMINI_MODEL_RE.test(usable)) return 'google';
    if (SessionCostProviderNormalizer.DEEPSEEK_MODEL_RE.test(usable)) return 'deepseek';
    if (SessionCostProviderNormalizer.KIMI_MODEL_RE.test(usable)) return 'kimi';
    return null;
  }

  /** True when the canonical provider is one of the CLI-backed providers deduped against `cli_event`. */
  isCliProvider(provider: string | null | undefined): boolean {
    const normalized = this.normalizeProvider(provider);
    return normalized !== null && SessionCostProviderNormalizer.CLI_PROVIDERS.has(normalized);
  }

  /**
   * Returns a trimmed model name when it is neither synthetic (`<...>`) nor a
   * generic placeholder (`unknown`, `default`, `auto`, provider slugs).
   */
  usableModel(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith('<')) return null;
    if (SessionCostProviderNormalizer.GENERIC_MODEL_PLACEHOLDERS.has(trimmed.toLowerCase())) {
      return null;
    }
    return trimmed;
  }

  /** Picks the first non-synthetic, non-generic model key from `modelUsage`. */
  firstUsableModelKey(keys: readonly string[] | null | undefined): string | null {
    if (!keys || keys.length === 0) return null;
    for (const key of keys) {
      const candidate = this.usableModel(key);
      if (candidate) return candidate;
    }
    return null;
  }
}
