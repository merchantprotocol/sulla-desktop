// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import type {
  MultiDomainObservationAddInput,
  MultiDomainObservationArchiveInput,
  MultiDomainObservationBookmarkAdvance,
  MultiDomainObservationDomain,
  MultiDomainObservationLevel,
  MultiDomainObservationListInput,
  MultiDomainObservationMergeEvidenceInput,
  MultiDomainObservationProvenance,
  MultiDomainObservationSearchInput,
  MultiDomainObservationSupersedeInput,
} from './MultiDomainObservationContracts';

export class MultiDomainObservationValidationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MultiDomainObservationValidationError';
  }
}

/** Raw caller input before validation; every field is untrusted. */
export type MultiDomainObservationRawInput = Record<string, unknown>;

/** Turns untrusted tool/writer input into bounded, normalized domain-memory requests. */
export class MultiDomainObservationValidator {
  static readonly DOMAINS: readonly MultiDomainObservationDomain[] = [
    'agent', 'business', 'environment', 'human', 'observation', 'projects', 'skills', 'world',
  ];

  static readonly LEVELS: readonly MultiDomainObservationLevel[] = ['fact', 'inference'];
  static readonly CORE_PROVENANCE_FIELDS = [
    'source_thread_id',
    'source_conversation_id',
    'from_seq',
    'to_seq',
    'evidence',
  ] as const;
  static readonly OPTIONAL_PROVENANCE_FIELDS = [
    'source_agent_id',
    'source_channel_id',
  ] as const;
  static readonly MAX_STATEMENT_LENGTH = 2_000;
  static readonly MAX_EVIDENCE_LENGTH = 4_000;
  static readonly MAX_LABEL_LENGTH = 500;
  static readonly MAX_CONTEXT_LENGTH = 1_000;
  static readonly MAX_QUERY_LENGTH = 500;
  static readonly MAX_LIMIT = 100;
  static readonly DEFAULT_LIMIT = 20;
  /** Largest value of a Postgres BIGINT. */
  static readonly MAX_SEQ = BigInt('9223372036854775807');

  validateAdd(
    raw: MultiDomainObservationRawInput,
    writtenBy: string,
    options?: { readonly requireProvenance?: boolean },
  ): MultiDomainObservationAddInput {
    return {
      domain:     this.domain(raw.domain, 'domain'),
      content:    this.standaloneSentence(raw.content),
      level:      this.level(raw.level),
      ...this.optionalBasis(raw.basis),
      provenance: this.optionalProvenance(raw, options?.requireProvenance === true),
      writtenBy:  this.writer(writtenBy),
    };
  }

  validateMergeEvidence(raw: MultiDomainObservationRawInput, writtenBy: string): MultiDomainObservationMergeEvidenceInput {
    return {
      observationId: this.uuid(raw.observation_id, 'observation_id'),
      level:         this.level(raw.level),
      ...this.optionalBasis(raw.basis),
      ...this.provenance(raw),
      writtenBy: this.writer(writtenBy),
    };
  }

  validateSupersede(
    raw: MultiDomainObservationRawInput,
    writtenBy: string,
    options?: { readonly requireProvenance?: boolean },
  ): MultiDomainObservationSupersedeInput {
    return {
      observationId:      this.uuid(raw.observation_id, 'observation_id'),
      expectedRevisionId: this.uuid(raw.revision_id, 'revision_id'),
      content:            this.standaloneSentence(raw.content),
      level:              this.level(raw.level),
      ...this.optionalBasis(raw.basis),
      reason:             this.boundedText(raw.reason, 'reason', MultiDomainObservationValidator.MAX_CONTEXT_LENGTH),
      provenance:         this.optionalProvenance(raw, options?.requireProvenance === true),
      writtenBy:          this.writer(writtenBy),
    };
  }

  /** An exact observation id; throws id_invalid otherwise. */
  validateObservationId(value: unknown): string {
    return this.uuid(value, 'observation_id');
  }

  validateArchive(raw: MultiDomainObservationRawInput, writtenBy: string): MultiDomainObservationArchiveInput {
    return {
      observationId: this.uuid(raw.observation_id, 'observation_id'),
      reason:        this.boundedText(raw.reason, 'reason', MultiDomainObservationValidator.MAX_CONTEXT_LENGTH),
      writtenBy:     this.writer(writtenBy),
    };
  }

  validateSearch(raw: MultiDomainObservationRawInput): MultiDomainObservationSearchInput {
    return {
      domains:         this.domains(raw.domains ?? raw.domain),
      query:           this.boundedText(raw.query, 'query', MultiDomainObservationValidator.MAX_QUERY_LENGTH),
      limit:           this.limit(raw.limit),
      includeArchived: raw.include_archived === true,
      includeHistory:  raw.include_history === true,
    };
  }

  validateList(raw: MultiDomainObservationRawInput): MultiDomainObservationListInput {
    const offset = raw.offset === undefined ? 0 : Number(raw.offset);
    if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) {
      throw new MultiDomainObservationValidationError('offset_invalid', 'offset must be a whole number from 0 to 100000');
    }
    return {
      domains:         this.domains(raw.domains ?? raw.domain),
      limit:           this.limit(raw.limit),
      offset,
      ...(raw.level === undefined ? {} : { level: this.level(raw.level) }),
      ...(raw.source_conversation_id === undefined
        ? {}
        : { sourceConversationId: this.boundedText(raw.source_conversation_id, 'source_conversation_id', MultiDomainObservationValidator.MAX_LABEL_LENGTH) }),
      includeArchived: raw.include_archived === true,
    };
  }

  validateBookmarkAdvance(input: MultiDomainObservationBookmarkAdvance): MultiDomainObservationBookmarkAdvance {
    const expectedSeq = this.seq(input.expectedSeq, 'expected_seq');
    const toSeq = this.seq(input.toSeq, 'to_seq');
    if (BigInt(toSeq) <= BigInt(expectedSeq)) {
      throw new MultiDomainObservationValidationError('bookmark_not_forward', 'A bookmark can only move forward');
    }
    return {
      domain:         this.domain(input.domain, 'domain'),
      conversationId: this.boundedText(input.conversationId, 'conversation_id', MultiDomainObservationValidator.MAX_LABEL_LENGTH),
      expectedSeq,
      toSeq,
    };
  }

  /** SHA-256 of the normalized sentence; equal for retries that differ only in case, spacing or Unicode form. */
  contentHash(content: string): string {
    const normalized = content.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
    return createHash('sha256').update(normalized, 'utf8').digest('hex');
  }

  domain(value: unknown, label: string): MultiDomainObservationDomain {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    const match = MultiDomainObservationValidator.DOMAINS.find(domain => domain === text);
    if (!match) {
      throw new MultiDomainObservationValidationError('domain_invalid', `${ label } must be one of: ${ MultiDomainObservationValidator.DOMAINS.join(', ') }`);
    }
    return match;
  }

  private domains(value: unknown): MultiDomainObservationDomain[] {
    const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
    if (!list.length || list.length > MultiDomainObservationValidator.DOMAINS.length) {
      throw new MultiDomainObservationValidationError('domain_invalid', `domains must name 1-8 of: ${ MultiDomainObservationValidator.DOMAINS.join(', ') }`);
    }
    return [...new Set(list.map(item => this.domain(item, 'domains')))];
  }

  /**
   * All-or-none provenance for add/supersede: undefined, null and blank strings count as absent.
   * When nothing is present, returns null unless requireProvenance is set (domain-writer threads).
   * When any provenance field (including optional extras source_agent_id / source_channel_id) is
   * given without all five core fields, refuses with provenance_partial naming the missing fields.
   */
  private optionalProvenance(
    raw: MultiDomainObservationRawInput,
    requireProvenance: boolean,
  ): MultiDomainObservationProvenance | null {
    const presentCore = MultiDomainObservationValidator.CORE_PROVENANCE_FIELDS.filter(field => !this.isBlank(raw[field]));
    const presentOptional = MultiDomainObservationValidator.OPTIONAL_PROVENANCE_FIELDS.filter(field => !this.isBlank(raw[field]));
    const presentAll = [...presentCore, ...presentOptional];

    if (presentAll.length === 0) {
      if (requireProvenance) {
        throw new MultiDomainObservationValidationError(
          'provenance_required_for_writer',
          `Domain memory writers must provide full transcript provenance (${ MultiDomainObservationValidator.CORE_PROVENANCE_FIELDS.join(', ') })`,
        );
      }
      return null;
    }

    const missingCore = MultiDomainObservationValidator.CORE_PROVENANCE_FIELDS.filter(field => this.isBlank(raw[field]));
    if (missingCore.length > 0) {
      const givenVerb = presentAll.length === 1 ? 'was' : 'were';
      const missingVerb = missingCore.length === 1 ? 'is' : 'are';
      throw new MultiDomainObservationValidationError(
        'provenance_partial',
        `Provenance is all-or-none: ${ presentAll.join(', ') } ${ givenVerb } given but ${ missingCore.join(', ') } ${ missingVerb } missing`,
      );
    }

    return this.provenance(raw);
  }

  private provenance(raw: MultiDomainObservationRawInput): MultiDomainObservationProvenance {
    const fromSeq = this.seq(raw.from_seq, 'from_seq');
    const toSeq = this.seq(raw.to_seq, 'to_seq');
    if (BigInt(toSeq) < BigInt(fromSeq)) {
      throw new MultiDomainObservationValidationError('seq_range_invalid', 'to_seq must be greater than or equal to from_seq');
    }
    const max = MultiDomainObservationValidator.MAX_LABEL_LENGTH;
    return {
      sourceThreadId:       this.boundedText(raw.source_thread_id, 'source_thread_id', max),
      sourceConversationId: this.boundedText(raw.source_conversation_id, 'source_conversation_id', max),
      ...(this.isBlank(raw.source_agent_id) ? {} : { sourceAgentId: this.boundedText(raw.source_agent_id, 'source_agent_id', max) }),
      ...(this.isBlank(raw.source_channel_id) ? {} : { sourceChannelId: this.boundedText(raw.source_channel_id, 'source_channel_id', max) }),
      fromSeq,
      toSeq,
      evidence: this.boundedText(raw.evidence, 'evidence', MultiDomainObservationValidator.MAX_EVIDENCE_LENGTH),
    };
  }

  private level(value: unknown): MultiDomainObservationLevel {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    const match = MultiDomainObservationValidator.LEVELS.find(level => level === text);
    if (!match) throw new MultiDomainObservationValidationError('level_invalid', 'level must be fact or inference');
    return match;
  }

  private optionalBasis(value: unknown): { basis?: string } {
    if (this.isBlank(value)) return {};
    return { basis: this.boundedText(value, 'basis', MultiDomainObservationValidator.MAX_CONTEXT_LENGTH) };
  }

  private writer(value: string): string {
    return this.boundedText(value, 'written_by', MultiDomainObservationValidator.MAX_LABEL_LENGTH);
  }

  private limit(value: unknown): number {
    if (value === undefined || value === null) return MultiDomainObservationValidator.DEFAULT_LIMIT;
    const limit = Math.trunc(Number(value));
    if (!Number.isFinite(limit)) return MultiDomainObservationValidator.DEFAULT_LIMIT;
    return Math.min(Math.max(limit, 1), MultiDomainObservationValidator.MAX_LIMIT);
  }

  private seq(value: unknown, label: string): string {
    const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' ? value.trim() : '';
    if (!/^(0|[1-9][0-9]*)$/.test(text) || BigInt(text) > MultiDomainObservationValidator.MAX_SEQ) {
      throw new MultiDomainObservationValidationError('seq_invalid', `${ label } must be a non-negative whole number`);
    }
    return text;
  }

  private uuid(value: unknown, label: string): string {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(text)) {
      throw new MultiDomainObservationValidationError('id_invalid', `${ label } must be an exact id from search_domain_memory or list_domain_memory`);
    }
    return text;
  }

  /** One bounded standalone sentence, as the original writer rules required. */
  private standaloneSentence(value: unknown): string {
    const sentence = this.boundedText(value, 'content', MultiDomainObservationValidator.MAX_STATEMENT_LENGTH);
    if (/[\r\n\u2028\u2029]/.test(sentence)) {
      throw new MultiDomainObservationValidationError('statement_not_standalone', 'Memory content must be one standalone sentence on one line');
    }
    if (!/[.!?]["'’”)]?$/.test(sentence) || /[.!?]["'’”)]?\s+\S/.test(sentence.slice(0, -1))) {
      throw new MultiDomainObservationValidationError('statement_not_standalone', 'Memory content must be exactly one complete sentence ending in . ! or ?');
    }
    return sentence;
  }

  private boundedText(value: unknown, label: string, limit: number): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new MultiDomainObservationValidationError('required_text_missing', `${ label } is required`);
    }
    const text = value.trim();
    if (text.length > limit) {
      throw new MultiDomainObservationValidationError('field_too_long', `${ label } exceeds ${ limit } characters`);
    }
    return text;
  }

  private isBlank(value: unknown): boolean {
    return value === undefined || value === null || (typeof value === 'string' && !value.trim());
  }
}
