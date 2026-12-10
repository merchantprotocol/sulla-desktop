// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type AgentTokenUsageProvider = 'claude-code' | 'codex' | 'antigravity';
export type AgentTokenUsageSessionMode = 'new' | 'resume' | 'reseed';

/** Provider counters only; deliberately excludes prompts, output text and credentials. */
export interface AgentTokenUsageSample {
  provider: AgentTokenUsageProvider;
  threadId: string;
  model: string;
  sessionMode: AgentTokenUsageSessionMode;
  /** Claude: fresh input. Codex: total input, including cached input. */
  inputTokens: number | null;
  /** Claude: cache reads. Codex: cached subset of inputTokens. */
  cachedInputTokens: number | null;
  /** Claude cache creation; Codex does not report cache writes. */
  cacheWriteInputTokens: number | null;
  /** Codex output includes reasoning tokens. Reasoning is a subset, not an extra charge. */
  outputTokens: number | null;
  reasoningTokens: number | null;
}

/** Whitelisted result for the worker-chart popover IPC; no transcript data. */
export interface AgentThreadTokenUsageSummary {
  threadId: string;
  provider: AgentTokenUsageProvider | 'mixed' | null;
  turns: number;
  inputTokens: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  estimatedCostUsd: number;
  cacheHitRate: number;
  newSessions: number;
  resumedSessions: number;
}

export const AGENT_THREAD_TOKEN_USAGE_CHANNEL = 'usage:agent-thread-summary';
