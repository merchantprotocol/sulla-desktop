// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it } from 'vitest';

import { AgentTranscriptStoragePolicy } from '@pkg/agent/services/AgentTranscriptStoragePolicy';

// risk: retention — malformed/too-short settings must not let retention delete the newest seven days.
it('enforces a seven-day minimum transcript retention age', () => {
  expect(new AgentTranscriptStoragePolicy(1).retentionAgeDays).toBe(7);
  expect(AgentTranscriptStoragePolicy.fromEnvironment({ SULLA_AGENT_TRANSCRIPT_RETENTION_DAYS: '7' }).retentionAgeDays).toBe(7);
  expect(AgentTranscriptStoragePolicy.fromEnvironment({ SULLA_AGENT_TRANSCRIPT_RETENTION_DAYS: '6' }).retentionAgeDays).toBe(14);
});
