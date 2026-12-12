// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MemoryRecallDeliveryLedgerSnapshot, MemoryRecallDeliveryScope } from './MemoryRecallDeliveryTypes';

interface ScopedRecallMetadata {
  readonly scope: MemoryRecallDeliveryScope;
  generation: number;
  version: number;
  readonly acknowledgedRevisionIds: Map<string, true>;
}

export interface MemoryRecallDeliveryLedgerOptions {
  readonly maxScopes?: number;
  readonly maxAcknowledgedRevisionsPerScope?: number;
}

/**
 * Bounded compare-and-set metadata for provider-retained recall context.
 * Evidence content is deliberately not accepted by this class.
 */
export class MemoryRecallDeliveryLedger {
  private readonly scopes = new Map<string, ScopedRecallMetadata>();
  private readonly maxScopes: number;
  private readonly maxAcknowledgedRevisionsPerScope: number;
  private readonly metadataIdentifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
  private generationCounter = 0;

  constructor(options: MemoryRecallDeliveryLedgerOptions = {}) {
    this.maxScopes = options.maxScopes ?? 64;
    this.maxAcknowledgedRevisionsPerScope = options.maxAcknowledgedRevisionsPerScope ?? 64;
    if (!Number.isSafeInteger(this.maxScopes) || this.maxScopes < 1) {
      throw new Error('Memory recall ledger maxScopes must be a positive safe integer.');
    }
    if (!Number.isSafeInteger(this.maxAcknowledgedRevisionsPerScope) || this.maxAcknowledgedRevisionsPerScope < 1) {
      throw new Error('Memory recall ledger maxAcknowledgedRevisionsPerScope must be a positive safe integer.');
    }
  }

  snapshot(scope: MemoryRecallDeliveryScope): MemoryRecallDeliveryLedgerSnapshot {
    const normalizedScope = this.copyValidatedScope(scope);
    const entry = this.stateFor(normalizedScope);
    return Object.freeze({
      generation: entry.generation,
      version: entry.version,
      acknowledgedRevisionIds: Object.freeze([...entry.acknowledgedRevisionIds.keys()]),
    });
  }

  isValidRevisionId(revisionId: string): boolean {
    return this.isValidMetadataIdentifier(revisionId);
  }

  isValidMetadataIdentifier(value: string): boolean {
    return typeof value === 'string' && this.metadataIdentifierPattern.test(value);
  }

  /** CAS: late or concurrent plans cannot acknowledge after a scope changes. */
  recordAcknowledgements(
    scope: MemoryRecallDeliveryScope,
    expectedGeneration: number,
    expectedVersion: number,
    revisionIds: readonly string[],
  ): boolean {
    const normalizedScope = this.copyValidatedScope(scope);
    const entry = this.scopes.get(this.scopeKey(normalizedScope));
    if (!entry || entry.generation !== expectedGeneration || entry.version !== expectedVersion || revisionIds.length === 0) return false;

    const uniqueRevisionIds = new Set<string>();
    for (const revisionId of revisionIds) {
      if (!this.isValidRevisionId(revisionId) || uniqueRevisionIds.has(revisionId)) return false;
      uniqueRevisionIds.add(revisionId);
    }

    const hasNewRevision = [...uniqueRevisionIds].some(revisionId => !entry.acknowledgedRevisionIds.has(revisionId));
    if (!hasNewRevision) return true;
    if (entry.version >= Number.MAX_SAFE_INTEGER) throw new Error('Memory recall ledger version exhausted.');

    for (const revisionId of uniqueRevisionIds) {
      entry.acknowledgedRevisionIds.set(revisionId, true);
      while (entry.acknowledgedRevisionIds.size > this.maxAcknowledgedRevisionsPerScope) {
        const oldestRevisionId = entry.acknowledgedRevisionIds.keys().next().value as string | undefined;
        if (oldestRevisionId === undefined) break;
        entry.acknowledgedRevisionIds.delete(oldestRevisionId);
      }
    }

    entry.version += 1;
    this.touch(normalizedScope, entry);
    return true;
  }

  /** A compaction invalidates all prior evidence-delivery acknowledgements. */
  invalidateForCompaction(scope: MemoryRecallDeliveryScope): boolean {
    return this.invalidateScope(scope);
  }

  /** Reset one exact branch/session/auth/provider scope. */
  invalidateScope(scope: MemoryRecallDeliveryScope): boolean {
    const normalizedScope = this.copyValidatedScope(scope);
    const entry = this.scopes.get(this.scopeKey(normalizedScope));
    if (!entry) return false;
    this.rotateGeneration(entry);
    this.touch(normalizedScope, entry);
    return true;
  }

  /** Revoke all provider scopes backed by this exact non-secret auth identity. */
  revokeAuthorizationScope(authorizationScopeId: string): number {
    this.assertMetadataIdentifier(authorizationScopeId, 'authorizationScopeId');
    let invalidated = 0;
    for (const entry of this.scopes.values()) {
      if (entry.scope.authorizationScopeId !== authorizationScopeId) continue;
      this.rotateGeneration(entry);
      invalidated += 1;
    }
    return invalidated;
  }

  /** Reset every provider context attached to one conversation branch/session. */
  resetBranchSession(branchId: string, sessionId: string): number {
    this.assertMetadataIdentifier(branchId, 'branchId');
    this.assertMetadataIdentifier(sessionId, 'sessionId');
    let invalidated = 0;
    for (const entry of this.scopes.values()) {
      if (entry.scope.branchId !== branchId || entry.scope.sessionId !== sessionId) continue;
      this.rotateGeneration(entry);
      invalidated += 1;
    }
    return invalidated;
  }

  private stateFor(scope: MemoryRecallDeliveryScope): ScopedRecallMetadata {
    const key = this.scopeKey(scope);
    const existing = this.scopes.get(key);
    if (existing) {
      this.touch(scope, existing);
      return existing;
    }

    while (this.scopes.size >= this.maxScopes) {
      const oldestScopeKey = this.scopes.keys().next().value as string | undefined;
      if (oldestScopeKey === undefined) break;
      this.scopes.delete(oldestScopeKey);
    }

    const entry: ScopedRecallMetadata = {
      scope: this.copyValidatedScope(scope),
      generation: this.nextGeneration(),
      version: 0,
      acknowledgedRevisionIds: new Map<string, true>(),
    };
    this.scopes.set(key, entry);
    return entry;
  }

  private rotateGeneration(entry: ScopedRecallMetadata): void {
    entry.generation = this.nextGeneration();
    entry.version = 0;
    entry.acknowledgedRevisionIds.clear();
  }

  private nextGeneration(): number {
    if (this.generationCounter >= Number.MAX_SAFE_INTEGER) throw new Error('Memory recall ledger generation exhausted.');
    this.generationCounter += 1;
    return this.generationCounter;
  }

  private touch(scope: MemoryRecallDeliveryScope, entry: ScopedRecallMetadata): void {
    const key = this.scopeKey(scope);
    this.scopes.delete(key);
    this.scopes.set(key, entry);
  }

  private scopeKey(scope: MemoryRecallDeliveryScope): string {
    return JSON.stringify([scope.branchId, scope.sessionId, scope.authorizationScopeId, scope.providerId]);
  }

  private copyValidatedScope(scope: MemoryRecallDeliveryScope): MemoryRecallDeliveryScope {
    this.assertMetadataIdentifier(scope.branchId, 'branchId');
    this.assertMetadataIdentifier(scope.sessionId, 'sessionId');
    this.assertMetadataIdentifier(scope.authorizationScopeId, 'authorizationScopeId');
    this.assertMetadataIdentifier(scope.providerId, 'providerId');
    return Object.freeze({
      branchId: scope.branchId,
      sessionId: scope.sessionId,
      authorizationScopeId: scope.authorizationScopeId,
      providerId: scope.providerId,
    });
  }

  private assertMetadataIdentifier(value: string, name: string): void {
    if (!this.isValidMetadataIdentifier(value)) {
      throw new Error(`Memory recall ledger ${ name } must be a short opaque identifier, not evidence or a credential.`);
    }
  }
}
