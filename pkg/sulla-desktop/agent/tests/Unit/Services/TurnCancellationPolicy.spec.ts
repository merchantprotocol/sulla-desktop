// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { TurnCancellationPolicy } from '../../../services/AgentContainerStartupRetry';
import { WakeAdmissionCancelledError } from '@pkg/main/power/WakeAdmissionTypes';

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

// Story: A cancelled chat run (Stop, superseded, shutdown) ends quietly, but a real provider failure still shows its error
// Asked: 2026-12-23 · Source: wake-safeguards REVISION-2 R2 + Opus review fix (narrower cancel detection)
// Catches: a provider error that merely wraps an internal AbortError being hidden from the chat as a "cancel"
describe('TurnCancellationPolicy', () => {
  const policy = new TurnCancellationPolicy();

  it('treats a provider error whose cause is an AbortError as a real failure', () => {
    expect(policy.isCancellation(new Error('provider failed', { cause: abortError() }))).toBe(false);
  });

  it('treats an ordinary error as a real failure', () => {
    expect(policy.isCancellation(new Error('boom'))).toBe(false);
  });

  it('treats a top-level AbortError as a cancellation', () => {
    expect(policy.isCancellation(abortError())).toBe(true);
  });

  it('treats an aborted run signal as a cancellation whatever the error is', () => {
    const controller = new AbortController();
    controller.abort();
    expect(policy.isCancellation(new Error('boom'), controller.signal)).toBe(true);
  });

  it('treats a WakeAdmissionCancelledError anywhere in the cause chain as a cancellation', () => {
    const cancelled = new WakeAdmissionCancelledError('aborted');
    expect(policy.isCancellation(new Error('wrapped', { cause: new Error('inner', { cause: cancelled }) }))).toBe(true);
  });
});
