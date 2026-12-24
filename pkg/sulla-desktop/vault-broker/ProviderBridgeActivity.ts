// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ProviderDiagnosticCode } from './ProviderLimitSignal';

/** Tracks provider-stream activity for the one agent container identified by pod id. */
export class ProviderBridgeActivity {
  private static readonly QUOTA_HEADER = /^x-codex-(?:primary|secondary)-(?:used-percent|window-minutes|reset-at|reset-after-seconds)$/;
  private readonly lastActivityByPod = new Map<string, number>();
  /** Chunks of a successful (<400) provider stream: real model output, including reasoning. */
  private readonly lastModelOutputByPod = new Map<string, number>();
  private readonly retryStatusListenersByPod = new Map<string, Set<(status: ProviderBridgeRetryStatus) => void>>();
  private readonly retryDiagnosticListenersByPod = new Map<string, Set<(evidence: ProviderBridgeDiagnosticEvidence) => void>>();
  private readonly quotaHeaderListeners = new Set<(reading: ProviderBridgeQuotaHeaders) => void>();

  mark(podId: string | undefined, at = Date.now()): void {
    if (!podId) return;
    this.lastActivityByPod.set(podId, at);
    // Container ids are unique; discard stale entries so long-lived hosts don't
    // accumulate ids from containers that have already exited.
    for (const [id, lastAt] of this.lastActivityByPod) {
      if (at - lastAt > 60 * 60_000) this.lastActivityByPod.delete(id);
    }
  }

  /**
   * Record a chunk of a successful provider stream. Unlike `mark`, this is
   * model output and counts as agent liveness; retry and error bodies never do.
   */
  markModelOutput(podId: string | undefined, at = Date.now()): void {
    if (!podId) return;
    this.lastModelOutputByPod.set(podId, at);
    for (const [id, lastAt] of this.lastModelOutputByPod) {
      if (at - lastAt > 60 * 60_000) this.lastModelOutputByPod.delete(id);
    }
  }

  lastModelOutputAt(podId: string | undefined): number {
    return podId ? (this.lastModelOutputByPod.get(podId) ?? 0) : 0;
  }

  isActiveSince(podId: string | undefined, since: number): boolean {
    return this.lastActivityAt(podId) > since;
  }

  lastActivityAt(podId: string | undefined): number {
    return podId ? (this.lastActivityByPod.get(podId) ?? 0) : 0;
  }

  publishRetryStatus(podId: string | undefined, status: ProviderBridgeRetryStatus): void {
    if (!podId) return;
    const event = Object.freeze({ ...status });
    for (const listener of this.retryStatusListenersByPod.get(podId) ?? []) {
      try { listener(event); } catch { /* status reporting must not affect the provider stream */ }
    }
  }

  /** Publish only safe classification fields to diagnostic consumers, separately from user-facing retry status. */
  publishRetryDiagnosticEvidence(
    podId: string | undefined,
    evidence: ProviderBridgeDiagnosticEvidenceInput,
    runId?: unknown,
  ): void {
    if (!podId || (evidence.status !== 429 && evidence.status !== 503)) return;
    const code = this.safeDiagnosticCode(evidence.diagnosticCode);
    const safeRunId = this.safeRunId(runId);
    const event: ProviderBridgeDiagnosticEvidence = Object.freeze({
      status: evidence.status,
      ...(code ? { diagnosticCode: code } : {}),
      ...(this.safeSeconds(evidence.retryAfterSeconds, 24 * 60 * 60) !== undefined
        ? { retryAfterSeconds: this.safeSeconds(evidence.retryAfterSeconds, 24 * 60 * 60) }
        : {}),
      ...(this.safeSeconds(evidence.resetAfterSeconds, 30 * 24 * 60 * 60) !== undefined
        ? { resetAfterSeconds: this.safeSeconds(evidence.resetAfterSeconds, 30 * 24 * 60 * 60) }
        : {}),
      ...(safeRunId ? { runId: safeRunId } : {}),
    });
    for (const listener of this.retryDiagnosticListenersByPod.get(podId) ?? []) {
      try { listener(event) } catch { /* diagnostic reporting must not affect the provider stream */ }
    }
  }

  /**
   * Publish the provider's own quota headers (e.g. Codex `x-codex-primary-used-percent`)
   * from one upstream response. Only allowlisted numeric quota headers leave the bridge.
   * Returns true when the response carried quota headers, whether or not anyone listens.
   */
  publishQuotaHeaders(providerId: string, headers: Pick<Headers, 'forEach'>): boolean {
    const quota: Record<string, string> = {};
    headers.forEach((value, name) => {
      const key = name.toLowerCase();
      if (ProviderBridgeActivity.QUOTA_HEADER.test(key) && /^\s*-?\d+(?:\.\d+)?\s*$/.test(value)) quota[key] = value.trim();
    });
    if (!Object.keys(quota).length) return false;
    const event: ProviderBridgeQuotaHeaders = Object.freeze({ providerId, headers: Object.freeze(quota) });
    for (const listener of this.quotaHeaderListeners) {
      try { listener(event) } catch { /* quota capture must not affect the provider stream */ }
    }
    return true;
  }

  subscribeQuotaHeaders(listener: (reading: ProviderBridgeQuotaHeaders) => void): () => void {
    this.quotaHeaderListeners.add(listener);
    return () => { this.quotaHeaderListeners.delete(listener) };
  }

  subscribeRetryStatus(podId: string | undefined, listener: (status: ProviderBridgeRetryStatus) => void): () => void {
    if (!podId) return () => {};
    let listeners = this.retryStatusListenersByPod.get(podId);
    if (!listeners) {
      listeners = new Set();
      this.retryStatusListenersByPod.set(podId, listeners);
    }
    listeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      listeners?.delete(listener);
      if (listeners?.size === 0) this.retryStatusListenersByPod.delete(podId);
    };
  }

  subscribeRetryDiagnosticEvidence(
    podId: string | undefined,
    listener: (evidence: ProviderBridgeDiagnosticEvidence) => void,
  ): () => void {
    if (!podId) return () => {};
    let listeners = this.retryDiagnosticListenersByPod.get(podId);
    if (!listeners) {
      listeners = new Set();
      this.retryDiagnosticListenersByPod.set(podId, listeners);
    }
    listeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      listeners?.delete(listener);
      if (listeners?.size === 0) this.retryDiagnosticListenersByPod.delete(podId);
    };
  }

  private safeDiagnosticCode(value: unknown): ProviderDiagnosticCode | undefined {
    switch (value) {
      case 'rate_limit_exceeded':
      case 'rate_limit_error':
      case 'usage_limit_reached':
      case 'usage_not_included':
      case 'overloaded_error':
      case 'service_unavailable':
        return value;
      default:
        return undefined;
    }
  }

  private safeSeconds(value: unknown, max: number): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Math.ceil(value), max) : undefined;
  }

  private safeRunId(value: unknown): string | undefined {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
  }
}

export interface ProviderBridgeRetryStatus {
  status:             429 | 503;
  /** Sanitized, bounded provider error.message only; never headers or credentials. */
  reason?:             string;
  retryAfterSeconds?: number;
  /** Strict allowlist field for diagnostic classification; free-form codes are omitted. */
  diagnosticCode?:     ProviderDiagnosticCode;
  resetAfterSeconds?:  number;
}

export interface ProviderBridgeQuotaHeaders {
  providerId: string;
  /** Allowlisted numeric quota headers only, lower-cased names. */
  headers:    Readonly<Record<string, string>>;
}

export interface ProviderBridgeDiagnosticEvidenceInput {
  status:             429 | 503;
  diagnosticCode?:    ProviderDiagnosticCode;
  retryAfterSeconds?: unknown;
  resetAfterSeconds?: unknown;
}

export interface ProviderBridgeDiagnosticEvidence {
  status:             429 | 503;
  diagnosticCode?:    ProviderDiagnosticCode;
  retryAfterSeconds?: number;
  resetAfterSeconds?: number;
  runId?:             string;
}

export const providerBridgeActivity = new ProviderBridgeActivity();
