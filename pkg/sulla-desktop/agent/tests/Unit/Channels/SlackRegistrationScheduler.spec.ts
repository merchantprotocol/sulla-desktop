// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SlackRegistrationScheduler, type SlackWorkspaceRegistrationSnapshot } from '@pkg/main/cloud/slack/SlackRegistrationScheduler';

function makeScheduler(initial: SlackWorkspaceRegistrationSnapshot) {
  let snapshot = initial;
  const register = vi.fn(async() => {});
  const scheduler = new SlackRegistrationScheduler({
    registerConnectedWorkspaces: register,
    registrationSnapshots: () => [snapshot],
  });
  return { scheduler, register, setSnapshot: (next: SlackWorkspaceRegistrationSnapshot) => { snapshot = next; } };
}

describe('SlackRegistrationScheduler', () => {
  afterEach(() => vi.useRealTimers());

  it('debounces repeated credential saves and forces one account-scoped check', async() => {
    // risk: repeated save notifications must not fan out duplicate Slack/Cloud registration requests
    vi.useFakeTimers();
    const { scheduler, register } = makeScheduler({ accountId: 'a1', registered: true });
    await scheduler.start();
    register.mockClear();

    scheduler.credentialChanged('a1');
    scheduler.credentialChanged('a1');
    scheduler.credentialChanged('a1');
    await vi.advanceTimersByTimeAsync(SlackRegistrationScheduler.CREDENTIAL_DEBOUNCE_MS - 1);
    expect(register).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(['a1'], new Set(['a1']));
    scheduler.dispose();
  });

  it('coalesces repeated saves during an in-flight registration without overlapping requests', async() => {
    // risk: a slow Cloud request must not overlap duplicate saves for the same Slack account
    vi.useFakeTimers();
    let resolveInitial!: () => void;
    let activeRegistrations = 0;
    let maxActiveRegistrations = 0;
    const register = vi.fn(async() => {
      activeRegistrations++;
      maxActiveRegistrations = Math.max(maxActiveRegistrations, activeRegistrations);
      if (register.mock.calls.length === 1) await new Promise<void>(resolve => { resolveInitial = resolve });
      activeRegistrations--;
    });
    const scheduler = new SlackRegistrationScheduler({
      registerConnectedWorkspaces: register,
      registrationSnapshots: () => [{ accountId: 'a1', registered: true }],
    });

    const initialRegistration = scheduler.start();
    scheduler.credentialChanged('a1');
    scheduler.credentialChanged('a1');
    scheduler.credentialChanged('a1');
    await vi.advanceTimersByTimeAsync(SlackRegistrationScheduler.CREDENTIAL_DEBOUNCE_MS);
    expect(register).toHaveBeenCalledTimes(1);
    resolveInitial();
    await initialRegistration;

    expect(register).toHaveBeenCalledTimes(2);
    expect(maxActiveRegistrations).toBe(1);
    scheduler.dispose();
  });

  it('makes registerAll await the all-accounts follow-up after an in-flight account check', async() => {
    // risk: inbound processing must not run after a partial registration pass while other Slack teams remain unknown
    vi.useFakeTimers();
    let resolveAccountCheck!: () => void;
    let resolveAllCheck!: () => void;
    const register = vi.fn(async(accountIds?: readonly string[]) => {
      if (accountIds) await new Promise<void>(resolve => { resolveAccountCheck = resolve });
      else await new Promise<void>(resolve => { resolveAllCheck = resolve });
    });
    const scheduler = new SlackRegistrationScheduler({
      registerConnectedWorkspaces: register,
      registrationSnapshots: () => [],
    });

    scheduler.credentialChanged('a1');
    await vi.advanceTimersByTimeAsync(SlackRegistrationScheduler.CREDENTIAL_DEBOUNCE_MS);
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0][0]).toEqual(['a1']);

    let allCheckFinished = false;
    const allCheck = scheduler.registerAll().then(() => { allCheckFinished = true });
    resolveAccountCheck();
    await vi.advanceTimersByTimeAsync(0);

    expect(register).toHaveBeenCalledTimes(2);
    expect(register.mock.calls[1][0]).toBeUndefined();
    expect(allCheckFinished).toBe(false);
    resolveAllCheck();
    await allCheck;
    expect(allCheckFinished).toBe(true);
    scheduler.dispose();
  });

  it('retries with 1, 2, 4, 8 and 10 minute delays, then stays capped at 10 minutes', async() => {
    // risk: transient Cloud/network failures must recover without a tight retry loop
    vi.useFakeTimers();
    const { scheduler, register } = makeScheduler({ accountId: 'a1', registered: false, lastRegistrationError: 'registration_failed' });
    await scheduler.start();
    for (const delayMs of [60_000, 120_000, 240_000, 480_000, 600_000, 600_000]) {
      const priorCalls = register.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delayMs);
      expect(register).toHaveBeenCalledTimes(priorCalls + 1);
    }
    scheduler.dispose();
  });

  it('resets the retry delay after success and cancels scheduled retries on stop', async() => {
    // risk: an old failure backoff must not delay recovery after registration succeeds
    vi.useFakeTimers();
    const { scheduler, register, setSnapshot } = makeScheduler({ accountId: 'a1', registered: false, lastRegistrationError: 'registration_failed' });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(60_000);
    setSnapshot({ accountId: 'a1', registered: true });
    await scheduler.registerAll();

    setSnapshot({ accountId: 'a1', registered: false, lastRegistrationError: 'registration_failed' });
    scheduler.credentialChanged('a1');
    await vi.advanceTimersByTimeAsync(SlackRegistrationScheduler.CREDENTIAL_DEBOUNCE_MS);
    const afterCredentialCheck = register.mock.calls.length;
    await vi.advanceTimersByTimeAsync(59_999);
    expect(register).toHaveBeenCalledTimes(afterCredentialCheck);
    await vi.advanceTimersByTimeAsync(1);
    expect(register).toHaveBeenCalledTimes(afterCredentialCheck + 1);

    scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
    const afterStop = register.mock.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(register).toHaveBeenCalledTimes(afterStop);
    scheduler.dispose();
  });

  it.each(['ownership_mismatch', 'workspace_claimed'] as const)('does not retry terminal %s failures', async(reason) => {
    // risk: terminal workspace ownership conflicts must wait for a human or a new credential change
    vi.useFakeTimers();
    const { scheduler, register } = makeScheduler({ accountId: 'a1', registered: false, lastRegistrationError: reason });
    await scheduler.start();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(register).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  it('rechecks a missing signing secret no sooner than the ten-minute cap', async() => {
    // risk: an empty secret should be visible immediately but must not hammer Cloud while absent
    vi.useFakeTimers();
    const { scheduler, register } = makeScheduler({ accountId: 'a1', registered: true, lastRegistrationError: 'signing_secret_missing' });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(SlackRegistrationScheduler.MISSING_SECRET_RECHECK_MS - 1);
    expect(register).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(register).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });

  it('retries a global account-list failure with the same capped backoff and clears it on success', async() => {
    // risk: a transient Vault metadata outage must not strand every Slack account without registration
    vi.useFakeTimers();
    let globalFailure: string | undefined = 'account_list_failed';
    const register = vi.fn(async() => {
      if (register.mock.calls.length === 2) globalFailure = undefined;
    });
    const scheduler = new SlackRegistrationScheduler({
      registerConnectedWorkspaces: register,
      registrationSnapshots: () => [],
      globalRegistrationFailure: () => globalFailure,
    });

    await scheduler.start();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(register).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(register).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SlackRegistrationScheduler.RETRY_DELAYS_MS.at(-1)! * 2);
    expect(register).toHaveBeenCalledTimes(2);
    scheduler.dispose();
  });
});
