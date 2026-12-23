// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Short pointer retained for compatibility with existing prompt-section IDs. */
import type { PromptBuildContext, PromptSection } from '../SystemPromptBuilder';

export const HEARTBEAT_GOAL_DEFAULT_CONTENT = 'Read the Shared Goals section for your Human’s goals and your own goals. Keep your goals there, and change them only through the `sulla goals/*` tools; never edit the Goals JSON by hand.';

export function buildHeartbeatGoalSection(ctx: PromptBuildContext): PromptSection | null {
  if (ctx.mode !== 'full') return null;
  if (!ctx.isHeartbeat) return null;

  return {
    id:             'heartbeat_goal',
    content:        HEARTBEAT_GOAL_DEFAULT_CONTENT,
    priority:       111,
    cacheStability: 'stable',
  };
}
