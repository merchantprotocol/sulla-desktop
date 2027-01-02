// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it } from 'vitest';

import { ToolCallOutcomeClassifier } from '@pkg/agent/services/ToolCallOutcomeClassifier';

// risk: data accuracy — null-like legacy error fields must not inflate failure counts, while explicit failures remain visible.
it('classifies null and absent errors as non-failures without hiding real failure signals', () => {
  const classifier = new ToolCallOutcomeClassifier();

  expect(classifier.isFailed({})).toBe(false);
  expect(classifier.isFailed({ error: undefined })).toBe(false);
  expect(classifier.isFailed({ error: null })).toBe(false);
  expect(classifier.isFailed({ error: 'null' })).toBe(false);
  expect(classifier.isFailed({ error: 'permission denied' })).toBe(true);
  expect(classifier.isFailed({ error: { message: 'permission denied' } })).toBe(true);
  expect(classifier.isFailed({ error: 'null', isError: true })).toBe(true);
  expect(classifier.isFailed({ isError: true })).toBe(true);
  expect(classifier.isFailed({ success: false })).toBe(true);
});
