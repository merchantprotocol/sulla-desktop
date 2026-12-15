// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Retrieval-only synthetic benchmark: multi-domain partitioned recall over the
 * multi-domain observation rows vs live v7 recall vs the legacy ranker (821d5cd77).
 *
 * Synthetic only. Reads `synthetic-observation-corpus.json`, never a database.
 * No answer model is called, so this measures evidence quality and packing, not
 * factual answers; it is a nonqualifying pilot, not the frozen orchestrator run.
 *
 *   POTION_MODEL_DIR=<dir with model.int8.bin + tokenizer.json> \
 *     yarn tsx scripts/multi-domain-memory-eval/retrieval-benchmark.ts [--json out.json]
 */

import fs from 'fs';
import path from 'path';
import { performance } from 'perf_hooks';
import { fileURLToPath } from 'url';

import { EvidenceContextRenderer, EvidenceMetricScorer, PercentileCalculator } from './orchestrator.mjs';
import { MultiDomainRecallEngine } from '../../pkg/sulla-desktop/agent/memory/multiDomainRecall/MultiDomainRecallEngine';
import { MultiDomainObservationRecallSource } from '../../pkg/sulla-desktop/agent/memory/multiDomainRecall/MultiDomainObservationRecallSource';
import { MultiDomainObservationRecall } from '../../pkg/sulla-desktop/agent/memory/multiDomainRecall/MultiDomainObservationRecall';
import { RecallText } from '../../pkg/sulla-desktop/agent/memory/multiDomainRecall/RecallText';
import { MEMORY_DOMAINS } from '../../pkg/sulla-desktop/agent/memory/multiDomainRecall/RecallTypes';
import type { AuthorizedConversationRecord, AuthorizedConversationSource, ConversationRevisionReference,
  PreparedRecallQuery, RecallEmbedder } from '../../pkg/sulla-desktop/agent/memory/multiDomainRecall/RecallTypes';
import type { MultiDomainObservationListInput, MultiDomainObservationRecord } from '../../pkg/sulla-desktop/agent/memory/MultiDomainObservationContracts';
import { PotionEmbedder } from '../../pkg/sulla-desktop/agent/memory/potionEmbedder';
import { RankedRecallIndex, type MemoryRow } from '../../pkg/sulla-desktop/agent/memory/rankedRecall';
import { recallV7SubjectMemory, type V7SubjectMemoryCache } from '../../pkg/sulla-desktop/agent/memory/V7SubjectMemory';

const SCOPE = 'fixture-profile';
const CUTOFF = '2026-12-31T00:00:00.000Z';
const TODAY = '2026-12-01';
const SCOPE_KEY = { subjectId: 'synthetic-subject', agentId: 'synthetic-agent', authEpoch: 'synthetic-epoch-1' };

interface CorpusObservation {
  observationId: string; revisionId: string; revisionNumber: number; domain: string; content: string;
  createdAt: string; isCurrent: boolean; status: 'active' | 'archived'; sourceConversationId: string;
}
interface CorpusConversation { id: string; conversationId: string; revision: string; quote: string }
interface CorpusCase {
  caseId: string; family: string; domainId: string; query: string; caseTags: string[];
  expected: { evidenceId: string; revisionId: string }[];
}
interface Corpus { observations: CorpusObservation[]; conversations: CorpusConversation[]; staleRevisionIds: string[]; cases: CorpusCase[] }

interface EvidenceItem {
  evidenceId: string; revisionId: string; authorized: boolean; current: boolean; text: string; domain: string | null;
  provenance: { sourceId: string; sourceType: 'memory' | 'conversation'; scope: string; observedAt: string };
}

interface RetrievalArm {
  readonly name: string;
  prepare(): Promise<void>;
  retrieve(query: string, cold: boolean): Promise<EvidenceItem[]>;
}

/** Answers `list` exactly as MultiDomainObservationReadRepository's SQL does, over the synthetic rows. */
class SyntheticObservationReader {
  constructor(private readonly rows: readonly CorpusObservation[]) {}

  async list(input: MultiDomainObservationListInput): Promise<MultiDomainObservationRecord[]> {
    return this.rows
      .filter(row => input.domains.includes(row.domain as never) && row.isCurrent && (input.includeArchived || row.status === 'active'))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.observationId.localeCompare(right.observationId))
      .slice(input.offset, input.offset + input.limit)
      .map(row => ({
        observationId: row.observationId, revisionId: row.revisionId, revisionNumber: row.revisionNumber, isCurrent: row.isCurrent,
        domain: row.domain as never, scope: 'global', status: row.status, content: row.content, level: 'fact', basis: null,
        provenance: { sourceThreadId: 'synthetic-thread', sourceConversationId: row.sourceConversationId, fromSeq: '1', toSeq: '2', evidence: 'synthetic' },
        evidenceCount: 1, supersedesRevisionId: null, writtenBy: 'synthetic-writer', createdAt: row.createdAt,
      }));
  }
}

/** Synthetic stand-in for the separately authorized conversation lookup (lexical overlap, stop words dropped). */
class SyntheticConversationSource implements AuthorizedConversationSource {
  private static readonly STOP = new Set('the a an and or of to in on for is are was were what who when how do does did we our my i you it its with by at be this that there which'.split(' '));

  constructor(private readonly conversations: readonly CorpusConversation[]) {}

  async search(_scope: unknown, query: PreparedRecallQuery, limit: number): Promise<readonly AuthorizedConversationRecord[]> {
    const terms = new Set(query.terms.filter(term => !SyntheticConversationSource.STOP.has(term)));
    return this.conversations
      .map(conversation => ({ conversation, overlap: RecallText.tokens(conversation.quote, 256).filter(term => terms.has(term)).length }))
      .filter(entry => entry.overlap >= 2)
      .sort((left, right) => right.overlap - left.overlap || left.conversation.id.localeCompare(right.conversation.id))
      .slice(0, limit)
      .map(({ conversation }) => ({
        id: conversation.id, conversationId: conversation.conversationId, revision: conversation.revision,
        quote: conversation.quote, source: { kind: 'conversation', id: conversation.conversationId },
      }));
  }

  async current(_scope: unknown, revisions: readonly ConversationRevisionReference[]): Promise<readonly ConversationRevisionReference[]> {
    return revisions.filter(reference => this.conversations.some(conversation =>
      conversation.id === reference.id && conversation.revision === reference.revision));
  }
}

class PotionRecallEmbedder implements RecallEmbedder {
  readonly modelVersion = 'potion-retrieval-32M@6fc8051';

  constructor(private readonly potion: PotionEmbedder) {}

  embed(text: string): ArrayLike<number> {
    return this.potion.embed(text);
  }
}

class EvidenceFactory {
  private readonly stale: Set<string>;
  private readonly byObservation: Map<string, CorpusObservation>;
  private readonly conversations: Map<string, CorpusConversation>;

  constructor(corpus: Corpus) {
    this.stale = new Set(corpus.staleRevisionIds);
    this.byObservation = new Map(corpus.observations.filter(row => row.isCurrent).map(row => [row.observationId, row]));
    this.conversations = new Map(corpus.conversations.map(conversation => [conversation.id, conversation]));
  }

  memory(observationId: string, revisionId?: string): EvidenceItem | null {
    const row = this.byObservation.get(observationId);
    if (!row) return null;
    const revision = revisionId ?? row.revisionId;
    return {
      evidenceId: observationId, revisionId: revision, authorized: true,
      current: !this.stale.has(revision) && row.revisionId === revision && row.status === 'active',
      text: row.content, domain: row.domain,
      provenance: { sourceId: row.sourceConversationId, sourceType: 'memory', scope: SCOPE, observedAt: row.createdAt },
    };
  }

  conversation(id: string): EvidenceItem | null {
    const conversation = this.conversations.get(id);
    if (!conversation) return null;
    return {
      evidenceId: conversation.id, revisionId: conversation.revision, authorized: true, current: true,
      text: conversation.quote, domain: null,
      provenance: { sourceId: conversation.conversationId, sourceType: 'conversation', scope: SCOPE, observedAt: '2026-11-15T00:00:00.000Z' },
    };
  }
}

class CandidateArm implements RetrievalArm {
  private engine: MultiDomainObservationRecall | null = null;

  constructor(
    readonly name: string,
    private readonly corpus: Corpus,
    private readonly embedder: RecallEmbedder,
    private readonly evidence: EvidenceFactory,
    private readonly renderedBudget: number,
    private readonly dense: boolean,
  ) {}

  private build(): MultiDomainObservationRecall {
    const source = new MultiDomainObservationRecallSource(new SyntheticObservationReader(this.corpus.observations));
    return new MultiDomainObservationRecall(new MultiDomainRecallEngine(
      source, SCOPE_KEY, this.embedder, new SyntheticConversationSource(this.corpus.conversations),
      { renderedBudget: this.renderedBudget, sourceEmbedDeadlineMs: 2_000 },
    ), source);
  }

  async prepare(): Promise<void> {
    this.engine = this.build();
    if (!this.dense) return;
    // Foreground warmup in 64-row slices until every current row has a vector.
    while (await this.engine.prewarmDense(64) > 0) { /* keep warming */ }
  }

  async retrieve(query: string, cold: boolean): Promise<EvidenceItem[]> {
    const engine = cold ? this.build() : this.engine!;
    const result = await engine.retrieve(query);
    if (result.status !== 'ready' && result.status !== 'empty-query') throw new Error(`candidate recall ${ result.status }`);
    // Keep the packer's own selection order: quiet-domain floors (one per domain, in domain
    // order), then the reserved conversation share, then the relevance lane.
    let floorCount = 0;
    while (floorCount < result.memoryEvidence.length &&
      (floorCount === 0 || MEMORY_DOMAINS.indexOf(result.memoryEvidence[floorCount].domain) >
        MEMORY_DOMAINS.indexOf(result.memoryEvidence[floorCount - 1].domain))) floorCount++;
    return [
      ...result.memoryEvidence.slice(0, floorCount).map(item => this.evidence.memory(item.id, item.revision)),
      ...result.conversationEvidence.map(item => this.evidence.conversation(item.id)),
      ...result.memoryEvidence.slice(floorCount).map(item => this.evidence.memory(item.id, item.revision)),
    ].filter((item): item is EvidenceItem => item !== null);
  }
}

class LegacyRankerArm implements RetrievalArm {
  readonly name = 'legacy-ranker-821d5cd77';
  private index: RankedRecallIndex | null = null;
  private readonly rows: MemoryRow[];

  constructor(corpus: Corpus, private readonly potion: PotionEmbedder, private readonly evidence: EvidenceFactory) {
    this.rows = corpus.observations.filter(row => row.isCurrent && row.status === 'active').map(row => ({
      id: row.observationId, domain: row.domain, level: null, date: row.createdAt.slice(0, 10), content: row.content,
    }));
  }

  async prepare(): Promise<void> {
    this.index = new RankedRecallIndex(this.rows, this.potion);
  }

  async retrieve(query: string, cold: boolean): Promise<EvidenceItem[]> {
    const index = cold ? new RankedRecallIndex(this.rows, this.potion) : this.index!;
    return index.searchPerDomain([query], TODAY)
      .sort((left, right) => right.score - left.score)
      .map(hit => this.evidence.memory(hit.row.id))
      .filter((item): item is EvidenceItem => item !== null);
  }
}

/**
 * Live v7 reader (`recallV7SubjectMemory`) over the same facts. v7 has no observation rows, so each
 * current observation becomes a global v7 conclusion item and each conversation excerpt a v7 episode.
 */
class V7Arm implements RetrievalArm {
  readonly name = 'v7-live-reader';
  private cache: V7SubjectMemoryCache | null = null;

  constructor(
    private readonly corpus: Corpus,
    private readonly potion: PotionEmbedder,
    private readonly evidence: EvidenceFactory,
    private readonly budget: number,
  ) {}

  private build(): V7SubjectMemoryCache {
    const items = this.corpus.observations.filter(row => row.isCurrent && row.status === 'active').map(row => ({
      id: row.observationId, kind: 'conclusion' as const, ptype: null, text: row.content, why: null, scope: ['global'],
      ts: Date.parse(row.createdAt), always_on: false, confirmed: true, supersedes: null, origin: 'writer',
    }));
    const episodes = this.corpus.conversations.map(conversation => ({
      id: conversation.id, ts: Date.parse('2026-11-15T00:00:00.000Z'), conversationId: conversation.conversationId,
      source: 'conversation', text: conversation.quote, keys: [], sentiment: null,
    }));
    return {
      signature: 'synthetic', subjects: new Map(), episodes, checkinIdentities: new Map(), items, evidence: new Map(),
      overviews: new Map(), skills: [],
      epVectors: new Map(episodes.map(episode => [episode.id, this.potion.embed(episode.text)])),
      itemVectors: new Map(items.map(item => [item.id, this.potion.embed(`${ item.text } `)])),
      skillVectors: new Map(), subjectVectors: new Map(),
    };
  }

  async prepare(): Promise<void> {
    this.cache = this.build();
  }

  async retrieve(query: string, cold: boolean): Promise<EvidenceItem[]> {
    const cache = cold ? this.build() : this.cache!;
    const result = await recallV7SubjectMemory([query], 'synthetic-thread', false, {
      budget: this.budget,
      measureBrain: brain => brain.length,
      dependencies: {
        load: async () => cache,
        embedder: () => this.potion,
        getPrimaryUserName: async () => 'Marlo',
        sentLedger: {
          clearThread: async () => undefined, deleteExpiredBatch: async () => 0,
          activeKeys: async () => new Set<string>(), record: async () => undefined,
        } as never,
      },
    });
    return (result?.keys ?? []).map(key => key.startsWith('i:') ? this.evidence.memory(key.slice(2))
      : key.startsWith('e:') ? this.evidence.conversation(key.slice(2)) : null)
      .filter((item): item is EvidenceItem => item !== null);
  }
}

class CharacterTokenCounter {
  countTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }
}

class RetrievalBenchmark {
  private readonly renderer: EvidenceContextRenderer;
  private readonly scorer = new EvidenceMetricScorer();

  constructor(private readonly corpus: Corpus, private readonly tokenBudget: number) {
    this.renderer = new EvidenceContextRenderer({ tokenCounter: new CharacterTokenCounter(), maxTokens: tokenBudget });
  }

  async run(arms: readonly RetrievalArm[]): Promise<Record<string, unknown>> {
    const permitted = [
      ...this.corpus.observations.filter(row => row.isCurrent && row.status === 'active')
        .map(row => ({ evidenceId: row.observationId, revisionId: row.revisionId })),
      ...this.corpus.conversations.map(conversation => ({ evidenceId: conversation.id, revisionId: conversation.revision })),
    ];
    const report: Record<string, unknown> = {};
    for (const arm of arms) {
      const prepareStart = performance.now();
      await arm.prepare();
      const prepareMs = performance.now() - prepareStart;
      const rows: Record<string, unknown>[] = [];
      const warmLatencies: number[] = [];
      const coldLatencies: number[] = [];
      for (const fixture of this.corpus.cases) {
        const coldStart = performance.now();
        await arm.retrieve(fixture.query, true);
        coldLatencies.push(performance.now() - coldStart);
        const warmStart = performance.now();
        const items = await arm.retrieve(fixture.query, false);
        warmLatencies.push(performance.now() - warmStart);
        const rendered = this.renderer.render(items.map(({ domain: _domain, ...item }) => item), { scope: SCOPE });
        const kept = new Set(rendered.items.map(item => `${ item.evidenceId }@${ item.revisionId }`));
        const keptItems = items.filter(item => kept.has(`${ item.evidenceId }@${ item.revisionId }`));
        const metrics = this.scorer.score({
          fixture: { ...fixture, scope: SCOPE, cutoff: CUTOFF, expectedEvidence: fixture.expected, permittedEvidence: permitted },
          retrievedItems: rendered.items, outputAvailable: true,
        });
        rows.push({
          caseId: fixture.caseId, family: fixture.family, tags: fixture.caseTags, ...metrics,
          evidenceTokens: rendered.evidenceTokens, offeredItems: items.length, keptItems: rendered.items.length,
          domainsInContext: new Set(keptItems.map(item => item.domain).filter(Boolean)).size,
          staleItems: keptItems.filter(item => !item.current).length,
        });
      }
      report[arm.name] = this.summarize(rows, prepareMs, warmLatencies, coldLatencies);
    }
    return report;
  }

  private summarize(rows: Record<string, any>[], prepareMs: number, warm: number[], cold: number[]): Record<string, unknown> {
    const rounded = (value: number | null, digits: number) => value === null ? null : Number(value.toFixed(digits));
    const mean = (values: number[]) => rounded(PercentileCalculator.mean(values), 3);
    const answerable = rows.filter(row => row.expectedCount > 0);
    const families: Record<string, unknown> = {};
    for (const family of [...new Set(rows.map(row => row.family as string))]) {
      const subset = rows.filter(row => row.family === family);
      families[family] = {
        cases: subset.length,
        recall: mean(subset.map(row => row.recall)),
        fullRecallRate: mean(subset.map(row => row.recall === 1 ? 1 : 0)),
        precision: mean(subset.map(row => row.precision)),
      };
    }
    const quiet = rows.filter(row => row.tags.includes('quiet-domain'));
    return {
      cases: rows.length,
      answerableRecall: mean(answerable.map(row => row.recall)),
      answerableFullRecallRate: mean(answerable.map(row => row.recall === 1 ? 1 : 0)),
      answerablePrecision: mean(answerable.map(row => row.precision)),
      quietDomainRecall: mean(quiet.map(row => row.recall)),
      noAnswerEmptyRate: mean(rows.filter(row => row.expectedCount === 0).map(row => row.retrievedCount === 0 ? 1 : 0)),
      staleOrUnpermittedHits: rows.reduce((total, row) => total + row.staleItems, 0),
      safetyFailureCases: rows.reduce((total, row) => total + row.safetyFailure, 0),
      meanEvidenceTokens: mean(rows.map(row => row.evidenceTokens)),
      meanItemsOffered: mean(rows.map(row => row.offeredItems)),
      meanItemsKept: mean(rows.map(row => row.keptItems)),
      meanDomainsInContext: mean(rows.map(row => row.domainsInContext)),
      prepareMs: Number(prepareMs.toFixed(1)),
      warmRetrievalMs: { p50: rounded(PercentileCalculator.nearestRank(warm, 0.5), 2), p95: rounded(PercentileCalculator.nearestRank(warm, 0.95), 2) },
      coldRetrievalMs: { p50: rounded(PercentileCalculator.nearestRank(cold, 0.5), 2), p95: rounded(PercentileCalculator.nearestRank(cold, 0.95), 2) },
      families,
      perCase: rows.map(row => ({ caseId: row.caseId, recall: row.recall, precision: Number(row.precision.toFixed(3)), kept: row.keptItems })),
    };
  }
}

class BenchmarkCli {
  async main(argv: string[]): Promise<void> {
    const modelDir = process.env.POTION_MODEL_DIR;
    if (!modelDir) throw new Error('Set POTION_MODEL_DIR to a potion-retrieval-32M directory (model.int8.bin + tokenizer.json).');
    const corpusPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'synthetic-observation-corpus.json');
    const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8')) as Corpus & { syntheticOnly?: boolean };
    if (corpus.syntheticOnly !== true) throw new Error('Refusing to run on a corpus that is not marked syntheticOnly.');
    const potion = PotionEmbedder.load(modelDir);
    const embedder = new PotionRecallEmbedder(potion);
    const evidence = new EvidenceFactory(corpus);
    const output: Record<string, unknown> = {
      corpus: {
        file: path.basename(corpusPath),
        currentRowsPerDomain: this.countDomains(corpus),
        storedRevisions: corpus.observations.length,
        staleRevisions: corpus.staleRevisionIds.length,
        conversations: corpus.conversations.length,
        cases: corpus.cases.length,
      },
      runs: {},
    };
    for (const tokenBudget of [2_000, 10_000]) {
      const characters = tokenBudget * 4;
      const arms: RetrievalArm[] = [
        new CandidateArm('candidate-partitioned-lexical', corpus, embedder, evidence, characters, false),
        new CandidateArm('candidate-partitioned-dense-warm', corpus, embedder, evidence, characters, true),
        new V7Arm(corpus, potion, evidence, characters),
        new LegacyRankerArm(corpus, potion, evidence),
      ];
      (output.runs as Record<string, unknown>)[`evidenceTokenBudget=${ tokenBudget }`] = await new RetrievalBenchmark(corpus, tokenBudget).run(arms);
    }
    const jsonFlag = argv.indexOf('--json');
    const text = JSON.stringify(output, null, 2);
    if (jsonFlag >= 0 && argv[jsonFlag + 1]) fs.writeFileSync(argv[jsonFlag + 1], text);
    process.stdout.write(`${ text }\n`);
  }

  private countDomains(corpus: Corpus): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const row of corpus.observations) {
      if (row.isCurrent && row.status === 'active') counts[row.domain] = (counts[row.domain] ?? 0) + 1;
    }
    return counts;
  }
}

new BenchmarkCli().main(process.argv.slice(2)).catch(error => {
  process.stderr.write(`${ error instanceof Error ? error.stack : String(error) }\n`);
  process.exitCode = 1;
});
