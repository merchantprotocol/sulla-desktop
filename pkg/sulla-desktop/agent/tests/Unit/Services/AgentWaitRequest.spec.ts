// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { AgentWaitRequest } from '../../../services/AgentWaitRequest';

describe('AgentWaitRequest', () => {
  it('accepts finite positive waits with a concise plain-English reason', () => {
    // risk: valid timed waits must preserve trimmed reason text and exact wake deadline.
    const now = new Date(1000);
    expect(AgentWaitRequest.create(5, '  FE CI running on cecd3fb  ', now)).toMatchObject({
      seconds: 5,
      reason:  'FE CI running on cecd3fb',
      wakeAt:  new Date(6000),
    });
    expect(AgentWaitRequest.create(0.5, 'fractional wait', now).wakeAt).toEqual(new Date(1500));
    expect(AgentWaitRequest.create(8 * 60 * 60, 'overnight migration window', now).wakeAt).toEqual(new Date(28_801_000));
  });

  it('rejects missing, empty, or whitespace-only reasons (T2-7)', () => {
    // risk: blank reasons make parked threads look mysteriously stopped instead of explaining what is awaited.
    for (const reason of [undefined, null, '', '   ', '\n\t  ', 123]) {
      expect(() => AgentWaitRequest.create(60, reason)).toThrow(/reason/i);
    }
  });

  it('rejects non-finite or non-positive timer durations', () => {
    // risk: invalid deadlines can strand workers or overwhelm the wake scheduler.
    for (const seconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => AgentWaitRequest.create(seconds, 'Waiting on CI checks')).toThrow('finite positive number');
    }
  });
});
