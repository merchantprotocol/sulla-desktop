// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { AgentWaitRequest } from '../../../services/AgentWaitRequest';

describe('AgentWaitRequest', () => {
  it('accepts finite positive waits without duration or reason limits', () => {
    // risk: restrictive timer bounds or required prose prevent a worker from waiting for its actual dependency.
    const now = new Date(1000);
    expect(AgentWaitRequest.create(5, '', now)).toMatchObject({
      seconds: 5,
      reason: 'Waiting for a scheduled check.',
      wakeAt: new Date(6000),
    });
    expect(AgentWaitRequest.create(0.5, 'fractional wait', now).wakeAt).toEqual(new Date(1500));
    expect(AgentWaitRequest.create(8 * 60 * 60, undefined, now).wakeAt).toEqual(new Date(28_801_000));
  });

  it('rejects only non-finite or non-positive timer durations', () => {
    // risk: invalid deadlines can strand workers or overwhelm the wake scheduler.
    for (const seconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => AgentWaitRequest.create(seconds, 'wait')).toThrow('finite positive number');
    }
  });
});
