// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { NetworkTrustAnswer, NetworkTrustDecision, NetworkTrustQuestion } from '../../../shared/macLinkNetworkTrust';
import type { NetworkChangeMonitor, NetworkClock } from './NetworkChangeMonitor';
import type { NetworkIdentity } from './NetworkIdentityProbe';
import type { NetworkTrustRecord, NetworkTrustStore } from './NetworkTrustStore';

export interface ILanLinkSurface {
  start(): Promise<void>;
  stop(): Promise<void>;
}

type SurfaceStatus = 'unknown' | 'active' | 'inactive';

interface SurfaceRegistration {
  surface: ILanLinkSurface;
  status: SurfaceStatus;
  removed: boolean;
}

export type NetworkTrustErrorReporter = (message: string, error: unknown) => void;
export type NetworkTrustQuestionListener = (question: NetworkTrustQuestion) => void;

/** Fails closed on network changes and enables LAN-only surfaces after a stable trusted-network decision. */
export class NetworkTrustGate {
  private readonly surfaces = new Map<ILanLinkSurface, SurfaceRegistration>();
  private readonly questionListeners = new Set<NetworkTrustQuestionListener>();
  private stateValue: 'trusted' | 'untrusted' = 'untrusted';
  private desiredTrusted = false;
  private currentIdentity: NetworkIdentity | null = null;
  private currentQuestionValue: NetworkTrustQuestion | null = null;
  private questionedKeyForVisit: string | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private identityEpoch = 0;
  private started = false;
  private unsubscribeMonitor: (() => void) | null = null;
  private surfaceSyncQueue: Promise<void> = Promise.resolve();
  private readonly debounceMs = 1500;

  constructor(
    private readonly monitor: NetworkChangeMonitor,
    private readonly trustStore: NetworkTrustStore,
    private readonly clock: NetworkClock,
    private readonly reportError: NetworkTrustErrorReporter = (message, error) => console.error(message, error),
    initialSurfaces: readonly ILanLinkSurface[] = [],
  ) {
    for (const surface of initialSurfaces) this.surfaces.set(surface, { surface, status: 'unknown', removed: false });
  }

  get state(): 'trusted' | 'untrusted' {
    return this.stateValue;
  }

  currentQuestion(): NetworkTrustQuestion | null {
    return this.currentQuestionValue ? { ...this.currentQuestionValue } : null;
  }

  on(event: 'trust-question', listener: NetworkTrustQuestionListener): () => void {
    if (event !== 'trust-question') return () => undefined;
    this.questionListeners.add(listener);
    return () => this.questionListeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.trustStore.load();
    this.started = true;
    this.unsubscribeMonitor = this.monitor.on('changed', identity => this.networkChanged(identity));
    await this.monitor.start();
  }

  async stop(): Promise<void> {
    if (this.debounceTimer !== null) this.clock.clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.unsubscribeMonitor?.();
    this.unsubscribeMonitor = null;
    this.started = false;
    this.monitor.stop();
    await this.setDesiredTrusted(false);
  }

  /** Composition-root hook for the Bonjour advertiser/browser and the LAN link listener only. */
  registerLanLinkSurface(surface: ILanLinkSurface): () => void {
    const existing = this.surfaces.get(surface);
    if (existing && !existing.removed) return () => undefined;

    const registration: SurfaceRegistration = { surface, status: 'unknown', removed: false };
    this.surfaces.set(surface, registration);
    void this.queueSurfaceSynchronization();
    return () => this.unregisterSurface(registration);
  }

  async answer(answer: NetworkTrustAnswer): Promise<boolean> {
    if (!this.isDecision(answer.decision) || !answer.key || this.currentQuestionValue?.key !== answer.key) return false;
    const identity = this.currentIdentity;
    if (!identity || identity.key !== answer.key) return false;
    await this.trustStore.set(answer.key, answer.decision, identity.displayName);
    if (this.currentIdentity?.key !== answer.key || this.currentQuestionValue?.key !== answer.key) return false;

    this.currentQuestionValue = null;
    this.questionedKeyForVisit = answer.key;
    await this.setDesiredTrusted(answer.decision === 'trusted');
    return true;
  }

  async setDecision(key: string, decision: NetworkTrustDecision, displayName: string | null): Promise<void> {
    await this.trustStore.set(key, decision, displayName);
    if (this.currentIdentity?.key !== key) return;
    this.currentQuestionValue = null;
    this.questionedKeyForVisit = key;
    await this.setDesiredTrusted(decision === 'trusted');
  }

  async forgetNetwork(key: string): Promise<void> {
    await this.trustStore.forget(key);
    if (this.currentIdentity?.key !== key) return;
    this.currentQuestionValue = null;
    this.questionedKeyForVisit = key;
    await this.setDesiredTrusted(false);
  }

  private networkChanged(identity: NetworkIdentity | null): void {
    const previousKey = this.currentIdentity?.key ?? null;
    const nextKey = identity?.key ?? null;
    this.currentIdentity = identity;
    const epoch = ++this.identityEpoch;
    if (this.debounceTimer !== null) this.clock.clearTimeout(this.debounceTimer);
    this.debounceTimer = null;

    if (previousKey !== nextKey) {
      this.currentQuestionValue = null;
      this.questionedKeyForVisit = null;
      // Never leave a LAN surface available while the new identity is being classified.
      void this.setDesiredTrusted(false);
    }
    if (!identity) return;

    this.debounceTimer = this.clock.setTimeout(() => {
      this.debounceTimer = null;
      void this.evaluate(identity, epoch);
    }, this.debounceMs);
  }

  private async evaluate(identity: NetworkIdentity, epoch: number): Promise<void> {
    if (epoch !== this.identityEpoch || this.currentIdentity?.key !== identity.key) return;
    let record: NetworkTrustRecord | null;
    try {
      record = await this.trustStore.get(identity.key);
    } catch (error) {
      this.reportError('[NetworkTrustGate] Could not read network trust; LAN remains disabled.', error);
      await this.setDesiredTrusted(false);
      return;
    }
    if (epoch !== this.identityEpoch || this.currentIdentity?.key !== identity.key) return;

    if (record?.decision === 'trusted') {
      this.currentQuestionValue = null;
      await this.setDesiredTrusted(true);
      return;
    }
    await this.setDesiredTrusted(false);
    if (record?.decision === 'public' || this.questionedKeyForVisit === identity.key) return;

    this.questionedKeyForVisit = identity.key;
    const question: NetworkTrustQuestion = {
      key: identity.key,
      displayName: identity.displayName,
      subnet: identity.subnet,
    };
    this.currentQuestionValue = question;
    this.publishQuestion(question);
  }

  private async setDesiredTrusted(trusted: boolean): Promise<void> {
    this.desiredTrusted = trusted;
    this.stateValue = trusted ? 'trusted' : 'untrusted';
    await this.queueSurfaceSynchronization();
  }

  private queueSurfaceSynchronization(): Promise<void> {
    const queued = this.surfaceSyncQueue.catch(() => undefined).then(async() => {
      const trusted = this.desiredTrusted;
      const registrations = [...this.surfaces.values()].filter(registration => !registration.removed);
      await Promise.all(registrations.map(registration => this.synchronizeSurface(registration, trusted)));
    });
    this.surfaceSyncQueue = queued;
    return queued;
  }

  private unregisterSurface(registration: SurfaceRegistration): void {
    if (registration.removed) return;
    registration.removed = true;
    if (this.surfaces.get(registration.surface) === registration) this.surfaces.delete(registration.surface);
    const queued = this.surfaceSyncQueue.catch(() => undefined).then(async() => {
      await this.synchronizeSurface(registration, false);
    });
    this.surfaceSyncQueue = queued;
  }

  private async synchronizeSurface(registration: SurfaceRegistration, trusted: boolean): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        if (trusted && registration.status !== 'active') {
          await registration.surface.start();
          registration.status = 'active';
        } else if (!trusted && registration.status !== 'inactive') {
          await registration.surface.stop();
          registration.status = 'inactive';
        }
        return;
      } catch (error) {
        this.reportError(`[NetworkTrustGate] Could not ${trusted ? 'start' : 'stop'} a LAN link surface (attempt ${attempt + 1}/3).`, error);
      }
    }
  }

  private publishQuestion(question: NetworkTrustQuestion): void {
    for (const listener of [...this.questionListeners]) {
      try {
        listener({ ...question });
      } catch (error) {
        this.reportError('[NetworkTrustGate] A trust-question listener failed.', error);
      }
    }
  }

  private isDecision(value: unknown): value is NetworkTrustDecision {
    return value === 'trusted' || value === 'not-now' || value === 'public';
  }
}
