// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Heartbeat Goal Section — the install's north-star goal for Heartbeat.
 * Priority: 111 (directly after the frozen heartbeat contract)
 * Modes: full
 *
 * Only included when ctx.isHeartbeat is true.
 *
 * The heartbeat contract (id 'heartbeat') is frozen and ignores DB rows. This
 * section is the human-owned counterpart: the shipped default tells Heartbeat
 * to derive the right north star, and the human replaces it with their own
 * goal through the System Prompt settings (DB row 'heartbeat_goal'). The
 * builder applies that row over this default like any registered section.
 */
import type { PromptBuildContext, PromptSection } from '../SystemPromptBuilder';

export const HEARTBEAT_GOAL_DEFAULT_CONTENT = `## Heartbeat Goal — North Star

Your Human has not written a north-star goal for this install yet. Derive the right one from verified evidence: read Memory/sulla/goals.md (the shared goals file) and the human and projects domain memory (sulla memory/search_domain_memory with domains human and projects). State it in one sentence with a measurable success metric and record it in Memory/sulla/goals.md under "Heartbeat partner goals", as the parent of your own goals. Never record it in Projects/; Projects holds only your Human's deliverables. Your Human can replace this section with their own north star at any time, and theirs always wins.`;

export const HEARTBEAT_GOAL_UNTRACEABLE_RETIRED_DEFAULT_SHA256 =
  'cec32d88d5d477eb06acc9e199632afbebc3d6dc98d2b412bd8e1d5c84c08a9d';

/**
 * SHA-256 of earlier shipped defaults of this section (hashes, so stale paths never ship as prompt text).
 * A stored row whose content hashes to one of these is stale shipped text, not the human's own north
 * star, so seeding refreshes it to the current default.
 */
export const HEARTBEAT_GOAL_RETIRED_DEFAULT_SHA256: readonly string[] = [
  // Retired shipped default with no matching source text in repository history.
  HEARTBEAT_GOAL_UNTRACEABLE_RETIRED_DEFAULT_SHA256,
  // The original shipped default from b59ca5c03 (also verified in main at 20dea26c4).
  'd5321153a81c128a57f96aeebe345a340cc1662832f3eb4b14002eac15ce47df',
  // Epic B S1 commit 47417e48 was never shipped to main, so its default is intentionally not retired here.
];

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
