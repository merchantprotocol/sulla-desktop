// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TurnTimingProvider } from './TurnTiming';

/** Resolves a provider-relative model choice (tier alias, CLI default) to an exact model id. */
export type TurnTimingModelIdResolver = (providerId: string, model: string | null | undefined) => string | undefined;

export interface TurnTimingRoute {
  provider: TurnTimingProvider;
  model: string | null;
}

/**
 * Maps a provider id and model choice to the stable TurnTiming labels.
 * CLI providers (Claude Code, Codex) go through the injected resolver so tier
 * aliases become exact ids and the CLI's own "default" stays unknown (null).
 */
export class TurnTimingRouteLabel {
  constructor(private readonly cliModelId: TurnTimingModelIdResolver) {}

  provider(providerId: string | null | undefined): TurnTimingProvider {
    const name = String(providerId ?? '').trim().toLowerCase();
    if (name === 'codex') return 'codex';
    if (name.includes('claude')) return 'claude';
    return ['openai', 'anthropic', 'api'].includes(name) ? 'api' : 'other';
  }

  route(providerId: string | null | undefined, model: string | null | undefined): TurnTimingRoute {
    const name = String(providerId ?? '').trim().toLowerCase();
    const provider = this.provider(name);
    const resolved = provider === 'codex' || provider === 'claude'
      ? this.cliModelId(name, model) ?? null
      : typeof model === 'string' && model.trim() ? model.trim() : null;
    return { provider, model: resolved };
  }
}
