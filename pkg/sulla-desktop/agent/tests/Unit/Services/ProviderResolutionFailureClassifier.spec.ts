// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it } from 'vitest';

import { ProviderResolutionFailureClassifier } from '@pkg/agent/services/ProviderResolutionFailureClassifier';

// Story: Provider retries recognize transient failures wrapped by a message-less outer error
// Asked: 2026-12-23 · Source: PR #4433 regression scenario 5
// Catches: returning false before walking an empty-message error's cause
it('classifies a transient cause beneath an empty top-level message', () => {
  const cause = Object.assign(new Error('provider catalog timed out'), { code: 'ETIMEDOUT' });
  const wrapped = Object.assign(new Error(''), { cause });

  expect(new ProviderResolutionFailureClassifier().isTransient(wrapped)).toBe(true);
});
