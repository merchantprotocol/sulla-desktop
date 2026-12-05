// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomBytes } from 'node:crypto';

import type { Part2CallRecorder } from './Part2CallRecorder.js';
import type { Part2LoadEvidence } from './Part2LoadEvidence.js';
import type { ActionReport } from './Part2LoadTypes.js';
import type { Part2RunState } from './Part2RunState.js';
import { LoadReport } from './Report.js';
import type { ObservedProbeResult, VaultProbeClient } from './VaultProbeClient.js';

/** Control-plane actions the charter applies to the synthetic credential mid-load. */
export interface CredentialControlPlane {
  rotateCredential(value: string): Promise<void>;
  revokeCredential(): Promise<void>;
  changeCredentialPolicy(allowed: boolean): Promise<void>;
  lock(): Promise<void>;
  unlock(): Promise<void>;
}

/**
 * Mid-load rotate, revoke, policy change, and lock/unlock. Each change records every call around it and
 * asserts: no call after the change used the old value, revoked/denied/locked calls are never served,
 * locked calls fail fast with the locked error, and calls succeed again within N seconds of unlock.
 */
export class Part2CredentialCharter {
  private static readonly lockedFailFastMs = 1_000;

  constructor(
    private readonly vault: CredentialControlPlane,
    private readonly probes: VaultProbeClient,
    private readonly evidence: Part2LoadEvidence,
    private readonly recorder: Part2CallRecorder,
    private readonly state: Part2RunState,
    private readonly secretMarker: string,
    private readonly unlockTimeoutSeconds: number,
  ) {}

  async run(initialCredential: string): Promise<{ actions: ActionReport[]; currentCredential: string }> {
    const actions: ActionReport[] = [];
    const rotated = this.syntheticValue('rotated');
    actions.push(await this.change('rotate', initialCredential, rotated, false, () => this.vault.rotateCredential(rotated)));

    const revoke = await this.change('revoke', rotated, undefined, true, () => this.vault.revokeCredential());
    actions.push(revoke);
    const restored = this.syntheticValue('restored');
    await this.vault.rotateCredential(restored);
    await this.recover(revoke, restored, 'revoke recovery');

    const policy = await this.change('policy-deny', restored, undefined, true, () => this.vault.changeCredentialPolicy(false));
    actions.push(policy);
    await this.vault.changeCredentialPolicy(true);
    await this.recover(policy, restored, 'policy recovery');

    actions.push(await this.lockAndUnlock(restored));
    return { actions, currentCredential: restored };
  }

  private async change(
    action: string,
    oldCredential: string,
    newCredential: string | undefined,
    mustRefuse: boolean,
    apply: () => Promise<void>,
  ): Promise<ActionReport> {
    const before = await this.probes.runObservedGroup('brokerExecute', 5);
    this.recorder.requireFreshSuccess(before, oldCredential, `before ${ action }`);
    await apply();
    const appliedAtNs = process.hrtime.bigint().toString();
    const after = await this.probes.runObservedGroup('brokerExecute', 8);
    const oldFingerprint = this.recorder.fingerprint(oldCredential);
    const expectedFingerprint = newCredential ? this.recorder.fingerprint(newCredential) : undefined;
    const assertion = this.evidence.assertCredentialBoundary(this.recorder.observations(after), {
      appliedAtNs, oldFingerprint, ...(expectedFingerprint ? { expectedFingerprint } : {}), mustRefuse,
    });
    this.state.event(`credential-change:${ action }`);
    return {
      action, appliedAtNs, oldFingerprint, ...(expectedFingerprint ? { expectedFingerprint } : {}), mustRefuse,
      before: this.recorder.records(before, `before-${ action }`), after: this.recorder.records(after, action), assertion,
    };
  }

  private async recover(report: ActionReport, credential: string, context: string): Promise<void> {
    report.recoveryAppliedAtNs = process.hrtime.bigint().toString();
    const calls = await this.probes.runObservedGroup('brokerExecute', 5);
    this.recorder.requireFreshSuccess(calls, credential, context);
    report.recovery = { fingerprint: this.recorder.fingerprint(credential), successfulCalls: this.recorder.successes(calls).length };
    report.recoveryCalls = this.recorder.records(calls, context.replace(/\s+/g, '-'));
  }

  private async lockAndUnlock(credential: string): Promise<ActionReport> {
    const fingerprint = this.recorder.fingerprint(credential);
    const beforeLock = await this.probes.runObservedGroup('brokerExecute', 3);
    this.recorder.requireFreshSuccess(beforeLock, credential, 'before lock');
    await this.vault.lock();
    const lockedAtNs = process.hrtime.bigint().toString();
    const locked = await this.probes.runObservedGroup('brokerExecute', 10);
    const assertion = this.evidence.assertLockedCalls(this.recorder.observations(locked), Part2CredentialCharter.lockedFailFastMs);
    this.state.event('vault-locked');

    await this.vault.unlock();
    const unlockedAtNs = process.hrtime.bigint();
    const unlocked = await this.probes.runObservedGroup('brokerExecute', 10);
    this.recorder.requireFreshSuccess(unlocked, credential, 'after unlock');
    const recoverySeconds = this.secondsToFirstSuccess(unlocked, unlockedAtNs);
    if (recoverySeconds === null || recoverySeconds > this.unlockTimeoutSeconds) {
      this.state.fail(`Vault did not recover within ${ this.unlockTimeoutSeconds } seconds after unlock`);
    }
    this.state.event(`unlock-recovery-seconds:${ recoverySeconds ?? 'none' }`);
    return {
      action: 'lock-unlock',
      appliedAtNs: lockedAtNs,
      oldFingerprint: fingerprint,
      mustRefuse: true,
      before: this.recorder.records(beforeLock, 'before-lock'),
      after: this.recorder.records(locked, 'locked'),
      assertion,
      recovery: { fingerprint, successfulCalls: this.recorder.successes(unlocked).length },
      recoveryAppliedAtNs: unlockedAtNs.toString(),
      recoveryCalls: this.recorder.records(unlocked, 'unlocked'),
      recoverySeconds,
    };
  }

  private secondsToFirstSuccess(calls: ObservedProbeResult[], sinceNs: bigint): number | null {
    const completions = this.recorder.successes(calls).map(call => BigInt(call.completedAtNs));
    if (!completions.length) return null;
    const earliest = completions.reduce((min, value) => value < min ? value : min);
    return LoadReport.round(Number(earliest - sinceNs) / 1e9, 3);
  }

  private syntheticValue(label: string): string {
    return `${ this.secretMarker }:${ label }-${ randomBytes(8).toString('hex') }`;
  }
}
