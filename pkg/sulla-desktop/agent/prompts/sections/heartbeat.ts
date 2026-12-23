// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Heartbeat Base Rules — non-removable system safety and authority rules.
 * Priority: 80 (before the assigned agent prompt at 90)
 * Modes: full, local
 *
 * Only included when ctx.isHeartbeat is true.
 */
import { heartbeatBasePrompt } from '../heartbeat';

import type { PromptBuildContext, PromptSection } from '../SystemPromptBuilder';

export function buildHeartbeatSection(ctx: PromptBuildContext): PromptSection | null {
  if (!ctx.isHeartbeat) return null;

  return {
    id:             'heartbeat',
    content:        heartbeatBasePrompt,
    priority:       80,
    // Static content gated on isHeartbeat, which never changes within a
    // session — safe to cache with the stable prefix.
    cacheStability: 'stable',
  };
}
