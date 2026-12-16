// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ConversationExcerptEscaper } from './ConversationExcerptEscaper';
import { ConversationExcerptPolicy } from './ConversationExcerptPolicy';
import type {
  ConversationExcerptCandidate,
  ConversationExcerptClock,
  ConversationExcerptEvidence,
  ConversationExcerptRequest,
  ConversationExcerptResult,
  ConversationMessageRevisionReference,
  CurrentConversationVisibility,
  EligibleConversationReference,
  TrustedConversationAuthorizationRepository,
  TrustedConversationScopeProvider,
  ConversationExcerptSource,
} from './ConversationExcerptContracts';

/**
 * Read-only conversation excerpt repository. Authorization chooses the IDs;
 * the query can never choose an arbitrary conversation ID. No instance is
 * composed by the runtime until trusted source and revision semantics exist.
 */
export class AuthorizedConversationExcerptRepository {
  constructor(
    private readonly scopes: TrustedConversationScopeProvider,
    private readonly authorization: TrustedConversationAuthorizationRepository,
    private readonly source: ConversationExcerptSource,
    private readonly clock: ConversationExcerptClock,
    private readonly escaper: ConversationExcerptEscaper,
  ) {}

  async prepareForSend(request: ConversationExcerptRequest): Promise<ConversationExcerptResult> {
    if (!this.isValidRequest(request)) return this.unavailable('invalid_request');

    const deadline = new ConversationExcerptDeadline(ConversationExcerptPolicy.maxSourceTimeMilliseconds);
    try {
      const scope = await deadline.run(this.scopes.resolveForCurrentInvocation(deadline.signal));
      if (!scope) return this.unavailable('unavailable');

      const eligible = await deadline.run(this.authorization.listEligibleConversationIds({
        scope,
        window: request.window,
        limit: ConversationExcerptPolicy.maxConversationCount,
        signal: deadline.signal,
      }));
      if (!this.isValidEligibleList(eligible)) return this.unavailable('invalid_source_response');
      if (eligible.length === 0) return this.ready([]);

      const currentBeforeRead = await deadline.run(this.authorization.readCurrentVisibilityAndRevision({
        scope,
        eligibleConversations: eligible,
        signal: deadline.signal,
      }));
      if (!this.visibilityMatches(eligible, currentBeforeRead)) return this.unavailable('authorization_changed');

      const candidates = await deadline.run(this.source.findUserExcerpts({
        eligibleConversationIds: eligible.map(reference => reference.conversationId),
        query: request.query,
        window: request.window,
        limit: ConversationExcerptPolicy.maxExcerptCount,
        maxContentBytes: ConversationExcerptPolicy.maxContentBytes,
        signal: deadline.signal,
      }));
      if (!this.isValidCandidateList(candidates, eligible)) return this.unavailable('invalid_source_response');

      const evidence = this.buildEvidence(candidates, eligible, request.window);
      if (!evidence) return this.unavailable('invalid_source_response');
      if (evidence.length === 0) return this.ready([]);

      // Last source operation before exposing any content. The trusted port
      // must re-check scope, visibility, eligibility, and each message revision.
      const messageRevisions = evidence.map((item): ConversationMessageRevisionReference => ({
        conversationId: item.conversationId,
        messageId: item.messageId,
        revisionToken: item.messageRevision,
      }));
      const stillCurrent = await deadline.run(this.authorization.revalidateForSend({
        scope,
        eligibleConversations: eligible,
        messageRevisions,
        signal: deadline.signal,
      }));
      if (deadline.signal.aborted) return this.unavailable('unavailable');
      if (stillCurrent !== true) return this.unavailable('authorization_changed');

      return this.ready(evidence);
    } catch {
      // Source errors and deadline expiry never degrade into unscoped reads.
      return this.unavailable('unavailable');
    } finally {
      deadline.dispose();
    }
  }

  private isValidRequest(request: ConversationExcerptRequest): boolean {
    if (!request || typeof request.query !== 'string' || !request.query.trim()) return false;
    if (request.query.length > ConversationExcerptPolicy.maxQueryCharacters) return false;
    if (new TextEncoder().encode(request.query).byteLength > ConversationExcerptPolicy.maxQueryBytes) return false;

    const from = request.window?.fromEpochMs;
    const to = request.window?.toEpochMs;
    const now = this.clock.nowEpochMilliseconds();
    return Number.isFinite(from)
      && Number.isFinite(to)
      && from < to
      && to <= now
      && to - from <= ConversationExcerptPolicy.maxWindowMilliseconds;
  }

  private isValidEligibleList(eligible: readonly EligibleConversationReference[]): boolean {
    if (!Array.isArray(eligible) || eligible.length > ConversationExcerptPolicy.maxConversationCount) return false;
    const ids = new Set<string>();
    return eligible.every((item) => {
      if (!this.isValidToken(item?.conversationId, ConversationExcerptPolicy.maxIdentifierCharacters)) return false;
      if (!this.isValidToken(item?.revisionToken, ConversationExcerptPolicy.maxRevisionCharacters)) return false;
      if (ids.has(item.conversationId)) return false;
      ids.add(item.conversationId);
      return true;
    });
  }

  private visibilityMatches(
    eligible: readonly EligibleConversationReference[],
    current: readonly CurrentConversationVisibility[],
  ): boolean {
    if (!Array.isArray(current) || current.length !== eligible.length) return false;
    const currentById = new Map<string, CurrentConversationVisibility>();
    for (const item of current) {
      if (!item || currentById.has(item.conversationId)) return false;
      currentById.set(item.conversationId, item);
    }
    return eligible.every((reference) => {
      const item = currentById.get(reference.conversationId);
      return item?.eligible === true
        && item.visibility === 'visible'
        && item.revisionToken === reference.revisionToken;
    });
  }

  private isValidCandidateList(
    candidates: readonly ConversationExcerptCandidate[],
    eligible: readonly EligibleConversationReference[],
  ): boolean {
    if (!Array.isArray(candidates) || candidates.length > ConversationExcerptPolicy.maxExcerptCount) return false;
    const eligibleIds = new Set(eligible.map(reference => reference.conversationId));
    const messageKeys = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate || !eligibleIds.has(candidate.conversationId)) return false;
      if (!this.isValidToken(candidate.messageId, ConversationExcerptPolicy.maxIdentifierCharacters)) return false;
      if (!/^\d{1,40}$/.test(candidate.seq)) return false;
      if (!this.isValidToken(candidate.revisionToken, ConversationExcerptPolicy.maxRevisionCharacters)) return false;
      const messageKey = `${ candidate.conversationId }\u0000${ candidate.messageId }`;
      if (messageKeys.has(messageKey)) return false;
      messageKeys.add(messageKey);
    }
    return true;
  }

  private buildEvidence(
    candidates: readonly ConversationExcerptCandidate[],
    eligible: readonly EligibleConversationReference[],
    window: ConversationExcerptRequest['window'],
  ): ConversationExcerptEvidence[] | null {
    const conversationRevisions = new Map<string, string>(eligible.map(
      reference => [reference.conversationId, reference.revisionToken] as const,
    ));
    const encoder = new TextEncoder();
    const evidence: ConversationExcerptEvidence[] = [];
    let usedBytes = 0;

    for (const candidate of candidates) {
      // No assistant/system/tool claims are surfaced; canonical messages have
      // no trusted claim-provenance field to distinguish verified assertions.
      if (candidate.role !== 'user' || candidate.content === null || candidate.content.length === 0) continue;
      const createdAtMs = Date.parse(candidate.createdAt);
      const updatedAtMs = Date.parse(candidate.updatedAt);
      if (!Number.isFinite(createdAtMs) || !Number.isFinite(updatedAtMs)) return null;
      if (createdAtMs < window.fromEpochMs || createdAtMs > window.toEpochMs) return null;

      const escaped = this.escaper.escapeWithinByteLimit(
        candidate.content,
        ConversationExcerptPolicy.maxContentBytes - usedBytes,
      );
      if (escaped.bytes === 0 && candidate.content.length > 0) break;

      const conversationRevision = conversationRevisions.get(candidate.conversationId);
      if (!conversationRevision) return null;
      evidence.push({
        conversationId: candidate.conversationId,
        messageId: candidate.messageId,
        seq: candidate.seq,
        role: 'user',
        createdAt: new Date(createdAtMs).toISOString(),
        updatedAt: new Date(updatedAtMs).toISOString(),
        conversationRevision,
        messageRevision: candidate.revisionToken,
        escapedContent: escaped.content,
        contentTrust: 'untrusted-user-context',
        truncated: escaped.truncated,
      });
      usedBytes += encoder.encode(escaped.content).byteLength;
      if (usedBytes >= ConversationExcerptPolicy.maxContentBytes) break;
    }

    return evidence;
  }

  private isValidToken(value: unknown, maxCharacters: number): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= maxCharacters;
  }

  private ready(evidence: readonly ConversationExcerptEvidence[]): ConversationExcerptResult {
    return { status: 'ready', evidence, facts: [] as const };
  }

  private unavailable(reason: 'invalid_request' | 'unavailable' | 'authorization_changed' | 'invalid_source_response'): ConversationExcerptResult {
    return { status: 'unavailable', reason, evidence: [], facts: [] as const };
  }
}

/** Per-call deadline is cleared on every path and aborts every injected port. */
class ConversationExcerptDeadline {
  private readonly controller = new AbortController();
  private readonly timeout: ReturnType<typeof setTimeout>;

  constructor(timeoutMs: number) {
    this.timeout = setTimeout(() => this.controller.abort(), timeoutMs);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  run<T>(operation: Promise<T>): Promise<T> {
    if (this.signal.aborted) return Promise.reject(new Error('deadline expired'));
    return new Promise<T>((resolve, reject) => {
      const cleanup = (): void => this.signal.removeEventListener('abort', onAbort);
      const onAbort = (): void => {
        cleanup();
        reject(new Error('deadline expired'));
      };
      this.signal.addEventListener('abort', onAbort, { once: true });
      operation.then(
        (value) => { cleanup(); resolve(value); },
        (error: unknown) => { cleanup(); reject(error); },
      );
    });
  }

  dispose(): void {
    clearTimeout(this.timeout);
    this.controller.abort();
  }
}
