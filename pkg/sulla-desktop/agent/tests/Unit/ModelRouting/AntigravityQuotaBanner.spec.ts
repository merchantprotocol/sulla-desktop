// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { UsageLimitReached } from '../../../languagemodels/failures';
import { AntigravityQuotaBanner } from '../../../languagemodels/quota/AntigravityQuotaBanner';

describe('AntigravityQuotaBanner', () => {
  // risk: a spent Google plan settled a delegated worker as `completed` after 7 s, and its parent relaunched it into the same quota.
  it('reads the agy banner and its compact reset duration', () => {
    const banner = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 16h11m51s.';
    expect(AntigravityQuotaBanner.match(banner)).toEqual({ resetsInSeconds: 16 * 3600 + 11 * 60 + 51 });
    expect(AntigravityQuotaBanner.match('Individual quota reached. Resets in 2d 3h')).toEqual({ resetsInSeconds: 2 * 86_400 + 3 * 3600 });
    expect(AntigravityQuotaBanner.match('⚠ Individual quota reached.')).toEqual({});
  });

  it('ignores ordinary replies that only mention quotas', () => {
    expect(AntigravityQuotaBanner.match('I checked: the Codex individual quota reached zero yesterday.')).toBeUndefined();
    expect(AntigravityQuotaBanner.match(`⚠ Individual quota reached. ${ 'x'.repeat(500) }`)).toBeUndefined();
    expect(AntigravityQuotaBanner.match('')).toBeUndefined();
    expect(AntigravityQuotaBanner.match(undefined)).toBeUndefined();
  });

  it('names Google Antigravity, not Codex, in the typed usage-limit failure', () => {
    const failure = new UsageLimitReached('antigravity', false, { retryAfterSeconds: 58_311 });
    expect(failure.message).toContain('Google Antigravity usage limit reached on the connected Google account');
    expect(failure.message).not.toContain('Codex');
  });
});
