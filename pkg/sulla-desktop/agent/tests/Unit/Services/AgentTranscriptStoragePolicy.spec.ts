// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it } from 'vitest';

import { AgentTranscriptStoragePolicy } from '@pkg/agent/services/AgentTranscriptStoragePolicy';

// Story: Transcript retention uses fixed seven-day normal and three-day emergency horizons
// Asked: 2026-12-15 · Source: ACCEPTANCE-transcript-rolling-trim.md A2/A7
// Catches: environment overrides restoring unbounded retention or changing the emergency horizon
it('keeps retention horizons fixed despite legacy environment overrides', () => {
  expect(AgentTranscriptStoragePolicy.NORMAL_RETENTION_AGE_DAYS).toBe(7);
  expect(AgentTranscriptStoragePolicy.EMERGENCY_RETENTION_AGE_DAYS).toBe(3);
  const policy = AgentTranscriptStoragePolicy.fromEnvironment({ SULLA_AGENT_TRANSCRIPT_RETENTION_DAYS: '365' });
  expect(policy).not.toHaveProperty('retentionAgeDays');
});
