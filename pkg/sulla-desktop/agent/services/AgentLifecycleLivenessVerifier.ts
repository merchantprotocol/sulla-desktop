// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LauncherCapabilityLiveSet } from './LauncherCapabilityLiveSet';
import { LivenessProbeTimeout } from './LivenessProbeTimeout';
import Logging from '@pkg/utils/logging';

export type LifecycleUnusableReason =
  | 'lifecycle-closed'
  | 'capability-liveness-lost'
  | 'container-gone'
  | 'container-not-running'
  | 'container-replaced';

export interface LifecycleReuseCheckResult {
  readonly reusable: boolean;
  readonly reason?:  LifecycleUnusableReason;
  readonly detail?:  string;
}

export interface LifecycleContainerInspectPort {
  inspect(id: string): Promise<any>;
}

export interface LifecycleContainerExpectation {
  readonly containerName:    string;
  readonly containerId?:     string;
  readonly startedAt?:       string;
  readonly capabilityJti:    string;
  readonly capabilityRun:    string;
  readonly sharedWorkspace?: boolean;
}

export interface LifecycleReconnectLogEntry {
  readonly reason:            string;
  readonly detail?:           string;
  readonly threadId?:         string;
  readonly jobId?:            string;
  readonly previousContainer: string;
  readonly container:         string;
  readonly runRotated:        boolean;
}

/** Sentinel for a container inspect that did not settle in time. */
class LifecycleProbeTimedOut {
  static readonly INSTANCE = new LifecycleProbeTimedOut();
  private constructor() {}
}

/**
 * Close reasons whose container may now belong to someone else: the name
 * resolves to a different container, or the same container was restarted by
 * another owner. Closing such a lifecycle releases its own capability hold,
 * session, leases and secrets, but must never stop or remove the container (R0).
 */
export class ContainerOwnershipReleasePolicy {
  static readonly RELEASE_ONLY_REASONS: ReadonlySet<string> = new Set(['container-replaced']);

  releasesOwnershipOnly(reason: string | undefined): boolean {
    return !!reason && ContainerOwnershipReleasePolicy.RELEASE_ONLY_REASONS.has(reason);
  }
}

/**
 * Verifies that an existing agent-container lifecycle is still genuinely live
 * before reuse: its `(jti, run)` must be live in memory AND present with the
 * exact same run in Redis, AND its backing container must still be running and
 * unreplaced.
 *
 * Transient Redis or Docker read failures return `unknown` rather than
 * `reusable: false` to avoid tearing down healthy containers in a reconnect
 * storm when a fresh lifecycle's Redis publish or container create would fail
 * for the same transient reason.
 */
export class AgentLifecycleLivenessVerifier {
  constructor(
    private readonly liveSet: Pick<LauncherCapabilityLiveSet, 'verifyLiveInMirror'>,
    private readonly runtime: LifecycleContainerInspectPort,
    private readonly log: { warn(message: string): void } = console,
    private readonly probeTimeout: LivenessProbeTimeout = new LivenessProbeTimeout(),
  ) {}

  async verifyContainerState(
    expectation: Pick<LifecycleContainerExpectation, 'containerName' | 'containerId' | 'startedAt' | 'capabilityJti' | 'sharedWorkspace'>,
  ): Promise<LifecycleReuseCheckResult | { readonly reusable: 'unknown'; readonly error: string }> {
    let details: any;
    try {
      // Bounded: a Docker stall reads as unknown instead of blocking every launch and turn.
      const inspected = await this.probeTimeout.run(
        // Settle errors as values: the timeout's fallback is for a stall only, so a
        // real "no such container" still reaches the catch below.
        () => this.runtime.inspect(expectation.containerName).then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
        LifecycleProbeTimedOut.INSTANCE,
      );
      if (inspected instanceof LifecycleProbeTimedOut) {
        return { reusable: 'unknown', error: 'container inspect timed out' };
      }
      if (!inspected.ok) throw inspected.error;
      details = inspected.value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/no such (container|object)/i.test(message)) {
        return { reusable: false, reason: 'container-gone', detail: 'missing' };
      }
      return { reusable: 'unknown', error: message };
    }
    if (!details) {
      return { reusable: false, reason: 'container-gone', detail: 'empty-inspect' };
    }
    if (details.State?.Running !== true) {
      return {
        reusable: false,
        reason:   'container-not-running',
        detail:   String(details.State?.Status ?? 'not-running'),
      };
    }
    if (expectation.containerId && details.Id && details.Id !== expectation.containerId) {
      return { reusable: false, reason: 'container-replaced', detail: 'container-id-changed' };
    }
    if (expectation.startedAt && details.State?.StartedAt && details.State.StartedAt !== expectation.startedAt) {
      return { reusable: false, reason: 'container-replaced', detail: 'started-at-changed' };
    }
    if (!expectation.sharedWorkspace) {
      const labelJti = details.Config?.Labels?.['com.sulla.capability-jti'];
      if (typeof labelJti === 'string' && labelJti && labelJti !== expectation.capabilityJti) {
        return { reusable: false, reason: 'container-replaced', detail: 'capability-jti-mismatch' };
      }
    }
    return { reusable: true };
  }

  async checkContainerAliveForRepublish(
    expectation: Pick<LifecycleContainerExpectation, 'containerName' | 'containerId' | 'startedAt' | 'capabilityJti' | 'sharedWorkspace'>,
  ): Promise<boolean | 'unknown'> {
    const check = await this.verifyContainerState(expectation);
    if (check.reusable === 'unknown') return 'unknown';
    return check.reusable;
  }

  async verifyReusable(
    expectation: LifecycleContainerExpectation,
    closed: boolean,
  ): Promise<LifecycleReuseCheckResult> {
    if (closed) return { reusable: false, reason: 'lifecycle-closed' };

    const mirrorCheck = await this.liveSet.verifyLiveInMirror(expectation.capabilityJti, expectation.capabilityRun);
    if (mirrorCheck.live === false) {
      // Prefer a container-replaced verdict so a container now owned by someone
      // else is released, never stopped (R0).
      const replacedCheck = await this.verifyContainerState(expectation);
      if (replacedCheck.reusable === false && replacedCheck.reason === 'container-replaced') {
        return replacedCheck;
      }
      return {
        reusable: false,
        reason:   'capability-liveness-lost',
        detail:   mirrorCheck.reason,
      };
    }
    if (mirrorCheck.live === 'unknown') {
      this.log.warn(
        `[AgentLifecycleLiveness] Redis liveness check unavailable for container=${ expectation.containerName } (${ mirrorCheck.error }); skipping forced teardown to avoid reconnect storm`,
      );
    }

    const containerCheck = await this.verifyContainerState(expectation);
    if (containerCheck.reusable === false) {
      return containerCheck;
    }
    if (containerCheck.reusable === 'unknown') {
      this.log.warn(
        `[AgentLifecycleLiveness] Container state inspect unavailable for container=${ expectation.containerName } (${ containerCheck.error }); skipping forced teardown to avoid reconnect storm`,
      );
    }

    return { reusable: true };
  }
}

/**
 * Emits one secret-free diagnostic log line per silent lifecycle reconnect.
 * Never logs capability tokens, JTIs, or run nonces.
 */
export class LifecycleReconnectLogger {
  // Default to the persisted main-process `background` log: console output is
  // not written to ~/Library/Logs/sulla-desktop in the packaged app.
  constructor(private readonly log: { info(message: string): void } = Logging.background) {}

  logReconnect(entry: LifecycleReconnectLogEntry): void {
    const fields = [
      `reason=${ entry.reason }`,
      ...(entry.detail ? [`detail=${ entry.detail }`] : []),
      ...(entry.threadId ? [`threadId=${ entry.threadId }`] : []),
      ...(entry.jobId ? [`jobId=${ entry.jobId }`] : []),
      `previousContainer=${ entry.previousContainer }`,
      `container=${ entry.container }`,
      `runRotated=${ entry.runRotated }`,
    ];
    this.log.info(`[AgentContainer] Silent lifecycle reconnect: ${ fields.join(' ') }`);
  }
}
