// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import type { MemoryRecallDeliveryLedgerSnapshot, MemoryRecallDeliveryScope, MemoryRecallRevisionIdentity } from './MemoryRecallDeliveryTypes';

interface ScopedRecallMetadata {
  readonly scope: MemoryRecallDeliveryScope;
  generation: number;
  version: number;
  resetPending: boolean;
  readonly acknowledgedRevisions: Map<string, MemoryRecallRevisionIdentity>;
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
  private readonly ledgerEpoch = randomUUID();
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
      ledgerEpoch: this.ledgerEpoch,
      generation: entry.generation,
      version: entry.version,
      resetPending: entry.resetPending,
      acknowledgedRevisions: Object.freeze([...entry.acknowledgedRevisions.values()]),
    });
  }

  isValidRevision(revision: MemoryRecallRevisionIdentity): boolean {
    return Boolean(revision)
      && this.isValidMetadataIdentifier(revision.id)
      && this.isValidMetadataIdentifier(revision.revision);
  }

  isValidMetadataIdentifier(value: string): boolean {
    return typeof value === 'string' && this.metadataIdentifierPattern.test(value);
  }

  /** CAS: late plans and receipts from reconstructed ledgers cannot mutate current metadata. */
  recordAcknowledgements(
    scope: MemoryRecallDeliveryScope,
    expectedLedgerEpoch: string,
    expectedGeneration: number,
    expectedVersion: number,
    revisions: readonly MemoryRecallRevisionIdentity[],
    freshSessionConfirmed: boolean,
  ): boolean {
    const normalizedScope = this.copyValidatedScope(scope);
    const entry = this.scopes.get(this.scopeKey(normalizedScope));
    if (!entry || expectedLedgerEpoch !== this.ledgerEpoch || entry.generation !== expectedGeneration || entry.version !== expectedVersion) return false;
    if (entry.resetPending && !freshSessionConfirmed) return false;

    const uniqueRevisionKeys = new Set<string>();
    for (const revision of revisions) {
      if (!this.isValidRevision(revision)) return false;
      const key = this.revisionKey(revision);
      if (uniqueRevisionKeys.has(key)) return false;
      uniqueRevisionKeys.add(key);
    }

    const hasNewRevision = [...uniqueRevisionKeys].some(revisionKey => !entry.acknowledgedRevisions.has(revisionKey));
    const resetChanged = entry.resetPending && freshSessionConfirmed;
    if (!hasNewRevision && !resetChanged) return true;
    if (entry.version >= Number.MAX_SAFE_INTEGER) throw new Error('Memory recall ledger version exhausted.');

    if (resetChanged) entry.resetPending = false;
    for (const revision of revisions) {
      const revisionKey = this.revisionKey(revision);
      entry.acknowledgedRevisions.set(revisionKey, Object.freeze({ id: revision.id, revision: revision.revision }));
      while (entry.acknowledgedRevisions.size > this.maxAcknowledgedRevisionsPerScope) {
        const oldestRevisionKey = entry.acknowledgedRevisions.keys().next().value as string | undefined;
        if (oldestRevisionKey === undefined) break;
        entry.acknowledgedRevisions.delete(oldestRevisionKey);
      }
    }

    entry.version += 1;
    this.touch(normalizedScope, entry);
    return true;
  }

  /** A reset-only positive provider response can clear revocation without any evidence. */
  recordFreshSessionConfirmation(
    scope: MemoryRecallDeliveryScope,
    expectedLedgerEpoch: string,
    expectedGeneration: number,
    expectedVersion: number,
  ): boolean {
    const normalizedScope = this.copyValidatedScope(scope);
    const entry = this.scopes.get(this.scopeKey(normalizedScope));
    if (!entry || expectedLedgerEpoch !== this.ledgerEpoch || entry.generation !== expectedGeneration
      || entry.version !== expectedVersion || !entry.resetPending) return false;
    if (entry.version >= Number.MAX_SAFE_INTEGER) throw new Error('Memory recall ledger version exhausted.');
    entry.resetPending = false;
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
    const entry = this.stateFor(normalizedScope);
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
      // An unknown scope may represent a reconstructed provider session; force it fresh-only.
      resetPending: true,
      acknowledgedRevisions: new Map<string, MemoryRecallRevisionIdentity>(),
    };
    this.scopes.set(key, entry);
    return entry;
  }

  private rotateGeneration(entry: ScopedRecallMetadata): void {
    entry.generation = this.nextGeneration();
    entry.version = 0;
    entry.resetPending = true;
    entry.acknowledgedRevisions.clear();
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
    return JSON.stringify([
      scope.branchId,
      scope.sessionId,
      scope.providerSessionEpochId,
      scope.authorizationScopeId,
      scope.providerId,
    ]);
  }

  private revisionKey(revision: MemoryRecallRevisionIdentity): string {
    return JSON.stringify([revision.id, revision.revision]);
  }

  private copyValidatedScope(scope: MemoryRecallDeliveryScope): MemoryRecallDeliveryScope {
    this.assertMetadataIdentifier(scope.branchId, 'branchId');
    this.assertMetadataIdentifier(scope.sessionId, 'sessionId');
    this.assertMetadataIdentifier(scope.providerSessionEpochId, 'providerSessionEpochId');
    this.assertMetadataIdentifier(scope.authorizationScopeId, 'authorizationScopeId');
    this.assertMetadataIdentifier(scope.providerId, 'providerId');
    return Object.freeze({
      branchId: scope.branchId,
      sessionId: scope.sessionId,
      providerSessionEpochId: scope.providerSessionEpochId,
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
