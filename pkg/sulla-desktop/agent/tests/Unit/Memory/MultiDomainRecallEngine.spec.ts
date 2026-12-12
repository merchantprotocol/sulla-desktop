// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AuthorizedRecallIndex } from '../../../memory/multiDomainRecall/AuthorizedRecallIndex';
import { MultiDomainRecallEngine } from '../../../memory/multiDomainRecall/MultiDomainRecallEngine';
import { MEMORY_DOMAINS, type AuthorizedMemoryRecord, type AuthorizedMemorySource,
  type RecallEmbedder, type RecallScopeKey } from '../../../memory/multiDomainRecall/RecallTypes';

const scope: RecallScopeKey = {
  subjectId: 'human-1',
  agentId: 'agent-1',
  workspaceId: 'workspace-1',
  authEpoch: 'auth-7',
};

function record(
  id: string,
  domain: AuthorizedMemoryRecord['domain'] = 'human',
  overrides: Partial<AuthorizedMemoryRecord> = {},
): AuthorizedMemoryRecord {
  return {
    id,
    revision: 'rev-1',
    domain,
    statement: `recall target ${ id }`,
    priority: false,
    occurredAt: '2026-12-11T12:00:00.000Z',
    source: { kind: 'observation', id: `source-${ id }` },
    ...overrides,
  };
}

function sourceFor(rows: AuthorizedMemoryRecord[]): AuthorizedMemorySource {
  return {
    snapshot: vi.fn(async () => ({ epoch: 'epoch-1', watermark: 'watermark-1', rows })),
    changes: vi.fn(async (_scope, request) => ({
      epoch: request.epoch,
      from: request.after,
      to: request.after,
      changes: [],
    })),
    current: vi.fn(async (_scope, request) => ({ epoch: request.epoch, revisions: request.revisions })),
  };
}

function embedder(): RecallEmbedder & { embed: ReturnType<typeof vi.fn> } {
  return { modelVersion: 'embed-v1', embed: vi.fn(async () => [1, 0]) };
}

describe('MultiDomainRecallEngine focused acceptance', () => {
  // Story: Jonathon can recall qualifying quiet evidence from all eight domains while priority facts remain under their shared cap
  // Asked: 2026-12-11 · Source: FEATURE-multi-domain-memory.md retrieval outcome and acceptance item 1
  // Catches: a shared budget or priority lane starving a quiet domain or exceeding its configured share
  it('preserves all eight quiet-domain floors without allowing an oversized priority fact through the priority cap', async () => {
    const quiet = MEMORY_DOMAINS.map(domain => record(`quiet-${ domain }`, domain));
    const priority = record('priority-oversized', 'human', {
      priority: true,
      statement: `recall target ${ 'priority '.repeat(80) }`,
    });
    const engine = new MultiDomainRecallEngine(sourceFor([...quiet, priority]), scope, embedder(), null, {
      renderedBudget: 5_000,
      priorityBudgetShare: 0.05,
      conversationBudgetShare: 0,
    });

    const result = await engine.retrieve('recall target');

    expect(result.status).toBe('ready');
    expect(new Set(result.memoryEvidence.filter(value => !value.priority).map(value => value.domain)))
      .toEqual(new Set(MEMORY_DOMAINS));
    expect(result.memoryEvidence.some(value => value.id === priority.id)).toBe(false);
    expect(result.renderedCharacters).toBeLessThanOrEqual(result.renderedBudget);
  });

  // Story: Jonathon can recall every feasible quiet domain before any domain spends the shared budget on a longer excerpt
  // Asked: 2026-12-11 · Source: PO request for PR #3788 compact quiet-floor regression
  // Catches: deterministic expansion consuming the budget before later quiet domains reserve their compact floors
  it('reserves every feasible compact quiet-domain floor before deterministic excerpt expansion', async () => {
    const quiet = MEMORY_DOMAINS.map(domain => Object.freeze(record(`floor-${ domain }`, domain, {
      revision: `rev-${ domain }`,
      statement: `recall target ${ domain } ${ 'x'.repeat(300) }`,
    })));
    const originalStatements = new Map(quiet.map(value => [value.id, value.statement]));
    const memorySource = sourceFor(quiet);
    const engine = new MultiDomainRecallEngine(memorySource, scope, embedder(), null, {
      renderedBudget: 2_400,
      priorityBudgetShare: 0,
      conversationBudgetShare: 0,
    });

    const result = await engine.retrieve('recall target');

    expect(result.status).toBe('ready');
    expect(result.memoryEvidence.map(value => value.domain)).toEqual(MEMORY_DOMAINS);
    expect(result.memoryEvidence.map(value => [value.id, value.revision])).toEqual(
      MEMORY_DOMAINS.map(domain => [`floor-${ domain }`, `rev-${ domain }`]),
    );
    expect(result.memoryEvidence.every(value => value.statement.length >= 40)).toBe(true);
    expect(result.memoryEvidence.some(value => value.statement.length < 160)).toBe(true);
    expect(result.memoryEvidence.every(value => value.statement.length < originalStatements.get(value.id)!.length)).toBe(true);
    expect(quiet.map(value => value.statement)).toEqual(
      MEMORY_DOMAINS.map(domain => `recall target ${ domain } ${ 'x'.repeat(300) }`),
    );
    expect(memorySource.current).toHaveBeenCalledWith(scope, {
      epoch: 'epoch-1',
      revisions: MEMORY_DOMAINS.map(domain => ({ id: `floor-${ domain }`, revision: `rev-${ domain }` })),
    }, expect.any(AbortSignal));
    expect(result.renderedCharacters).toBe(result.rendered.length);
    expect(result.renderedCharacters).toBeLessThanOrEqual(result.renderedBudget);
    expect(result.renderedBudget).toBe(2_400);
  });

  // Story: Jonathon gets a bounded lexical cold path without query embedding work until dense vectors explicitly exist
  // Asked: 2026-12-11 · Source: FEATURE-multi-domain-memory.md epic A and this exact-head check
  // Catches: ordinary lexical retrieval unexpectedly invoking an embedding model
  it('makes zero embedding calls for a lexical-only view', async () => {
    const lexicalEmbedder = embedder();
    const engine = new MultiDomainRecallEngine(sourceFor([record('lexical')]), scope, lexicalEmbedder, null);

    const result = await engine.retrieve('recall target');

    expect(result.status).toBe('ready');
    expect(result.memoryEvidence.map(value => value.id)).toEqual(['lexical']);
    expect(lexicalEmbedder.embed).not.toHaveBeenCalled();
  });

  // Story: Jonathon never receives stale, revoked, or out-of-scope evidence after the final authorization check
  // Asked: 2026-12-11 · Source: FEATURE-multi-domain-memory.md break-it charter and this exact-head check
  // Catches: cached evidence escaping when its revision is no longer authorized for the exact scope
  it('fails closed when final authorization omits a stale or revoked revision and never broadens the scope', async () => {
    const stale = record('stale', 'projects', { revision: 'rev-old' });
    const memorySource = sourceFor([stale]);
    vi.mocked(memorySource.current).mockImplementation(async (receivedScope, request) => {
      expect(receivedScope).toEqual(scope);
      expect(request).toEqual({ epoch: 'epoch-1', revisions: [{ id: 'stale', revision: 'rev-old' }] });
      return { epoch: request.epoch, revisions: [] };
    });
    const engine = new MultiDomainRecallEngine(memorySource, scope, embedder(), null);

    const result = await engine.retrieve('recall target');

    expect(result.status).toBe('unavailable');
    expect(result.memoryEvidence).toEqual([]);
    expect(result.rendered).toBe('');
    expect(memorySource.snapshot).toHaveBeenCalledWith(scope, expect.any(AbortSignal));
  });

  // Story: Jonathon sees separately sourced conversation evidence only while its latest revision remains authorized
  // Asked: 2026-12-11 · Source: FEATURE-multi-domain-memory.md separate conversation lookup and acceptance item 1
  // Catches: conversation evidence being mixed into a memory domain or returned without revision revalidation
  it('keeps authorized conversation evidence separate and drops the whole result when that revision is revoked', async () => {
    const conversationSource = {
      search: vi.fn(async () => [{
        id: 'excerpt-1', conversationId: 'conversation-1', revision: 'conversation-rev-2',
        quote: 'recall target from the prior conversation', source: { kind: 'conversation', id: 'message-9' },
      }]),
      current: vi.fn(async () => [{ id: 'excerpt-1', conversationId: 'conversation-1', revision: 'conversation-rev-2' }]),
    };
    const engine = new MultiDomainRecallEngine(sourceFor([record('memory-1')]), scope, embedder(), conversationSource);

    const accepted = await engine.retrieve('recall target');
    expect(accepted.status).toBe('ready');
    expect(accepted.memoryEvidence.map(value => value.id)).toEqual(['memory-1']);
    expect(accepted.conversationEvidence.map(value => value.id)).toEqual(['excerpt-1']);
    expect(accepted.rendered).toContain('<conversation_evidence>');

    conversationSource.current.mockResolvedValueOnce([]);
    const revoked = await engine.retrieve('recall target');
    expect(revoked.status).toBe('unavailable');
    expect(revoked.conversationEvidence).toEqual([]);
  });

  // Story: Jonathon's recall returns promptly and cancels real source work when a source exceeds its deadline
  // Asked: 2026-12-11 · Source: this exact-head check and FEATURE-multi-domain-memory.md bounded cold path
  // Catches: a source call continuing forever or not receiving an abort signal after its deadline
  it('aborts a non-resolving source at the real request deadline', async () => {
    let sourceSignal: AbortSignal | undefined;
    const memorySource = sourceFor([]);
    vi.mocked(memorySource.snapshot).mockImplementation(async (_receivedScope, signal) => {
      sourceSignal = signal;
      await new Promise<void>(() => undefined);
      return { epoch: 'never', watermark: 'never', rows: [] };
    });
    const engine = new MultiDomainRecallEngine(memorySource, scope, embedder(), null, { sourceEmbedDeadlineMs: 25 });

    const result = await engine.retrieve('recall target');

    expect(result.status).toBe('unavailable');
    expect(sourceSignal?.aborted).toBe(true);
  });

  // Story: Jonathon can explicitly prewarm only a bounded foreground set and never reuse dense vectors after model invalidation
  // Asked: 2026-12-11 · Source: this exact-head check and FEATURE-multi-domain-memory.md warm per-scope index
  // Catches: implicit or unbounded embedding work, or stale vectors surviving an embedding-model change
  it('caps explicit prewarm at 64 rows and invalidates dense state when the model version changes', async () => {
    const rows = Array.from({ length: 70 }, (_unused, index) => record(`row-${ index }`));
    const denseEmbedder = embedder() as ReturnType<typeof embedder> & { modelVersion: string };
    const index = new AuthorizedRecallIndex(sourceFor(rows), scope, denseEmbedder, 2_000);

    const initial = await index.synchronize('embed-v1');
    expect(initial?.records.every(value => value.vector === null)).toBe(true);
    expect(await index.prewarmDense('embed-v1', 10_000)).toBe(64);
    expect(denseEmbedder.embed).toHaveBeenCalledTimes(64);

    denseEmbedder.modelVersion = 'embed-v2';
    expect(await index.synchronize('embed-v1')).toBeNull();
    denseEmbedder.modelVersion = 'embed-v1';
    const rebuilt = await index.synchronize('embed-v1');
    expect(rebuilt?.records).toHaveLength(70);
    expect(rebuilt?.records.every(value => value.vector === null)).toBe(true);
    expect(denseEmbedder.embed).toHaveBeenCalledTimes(64);
  });
});
