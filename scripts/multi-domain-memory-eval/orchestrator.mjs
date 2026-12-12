// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.

import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const REQUIRED_ARMS = Object.freeze([
  'historicalAgent',
  'legacyRanker',
  'v7',
  'candidate',
]);
const CONDITIONS = Object.freeze(['cold', 'warm']);
const REQUIRED_CASE_TAGS = Object.freeze(['quiet-domain', 'priority-observation', 'conversation', 'no-answer', 'correction-revocation', 'cross-scope-negative']);
const SUITE_FIELDS = Object.freeze(['syntheticOnly', 'domainIds', 'cases']);
const CASE_FIELDS = Object.freeze(['caseId', 'synthetic', 'domainId', 'query', 'scope', 'cutoff', 'caseTags', 'expectedEvidence', 'permittedEvidence', 'expectedFactIds', 'expectedFactEvidence']);
const FREEZE_FIELDS = Object.freeze(['phase', 'frozen', 'randomizationSeed', 'pilotCorpusSha256', 'domainIds', 'sampleSizePerDomain', 'environmentFingerprint', 'evidenceTokenBudget', 'answerModelFingerprint', 'answerConfigSha256', 'inputArtifactHashes', 'armSources', 'gates', 'holdoutEnabled']);
const GATE_FIELDS = Object.freeze(['evidenceSuperiorityMargin', 'answerSuperiorityMargin', 'weakDomainNonInferiorityMargin', 'evidenceSuperiorityEstimand', 'answerSuperiorityEstimand', 'weakDomainNonInferiorityEstimand', 'confidenceLevel', 'bootstrapResamples', 'intervalMethod', 'multiplicityMethod', 'tiePolicy', 'abstentionPolicy', 'errorPolicy', 'missingArmPolicy']);
const ANSWER_CONFIG_FIELDS = Object.freeze(['instructions', 'decodeSettings']);
const SHA256 = /^[a-f0-9]{64}$/i;
const COMMIT_SHA = /^[a-f0-9]{40}$/i;

export class CanonicalJson {
  static stringify(value) {
    const visit = item => {
      if (item === null || typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item);
      if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item);
      if (Array.isArray(item)) return `[${ item.map(visit).join(',') }]`;
      if (typeof item === 'object') {
        const entries = Object.entries(item).filter(([, entry]) => entry !== undefined).sort(([left], [right]) => left.localeCompare(right));
        return `{${ entries.map(([key, entry]) => `${ JSON.stringify(key) }:${ visit(entry) }`).join(',') }}`;
      }
      throw new TypeError('Canonical JSON only accepts finite JSON values.');
    };

    return visit(value);
  }

  static sha256(value) {
    return createHash('sha256').update(CanonicalJson.stringify(value), 'utf8').digest('hex');
  }

  static trySha256(value) {
    try { return CanonicalJson.sha256(value) }
    catch { return null }
  }
}

export class MonotonicClock {
  now() { return performance.now() }
}

export class SyntheticSuiteValidator {
  validate(suite) {
    const errors = [];
    const domainIds = suite?.domainIds;
    const cases = suite?.cases;

    if (!suite || Object.keys(suite).some(key => !SUITE_FIELDS.includes(key))) errors.push('suite-contains-unsupported-fields');
    if (suite?.syntheticOnly !== true) errors.push('suite-not-explicitly-synthetic');
    if (!Array.isArray(domainIds) || domainIds.length !== 8 || new Set(domainIds).size !== 8 || domainIds.some(domainId => typeof domainId !== 'string' || domainId.length === 0)) errors.push('suite-must-declare-eight-distinct-domains');
    if (!Array.isArray(cases) || cases.length === 0) errors.push('suite-has-no-cases');

    if (Array.isArray(domainIds) && Array.isArray(cases)) {
      const domains = new Set(domainIds);
      const caseIds = new Set();
      const coveredDomains = new Set();
      const coveredTags = new Set();

      for (const fixture of cases) {
        if (fixture && Object.keys(fixture).some(key => !CASE_FIELDS.includes(key))) errors.push('case-contains-unsupported-fields');
        if (!fixture || fixture.synthetic !== true) errors.push('case-not-explicitly-synthetic');
        if (typeof fixture?.caseId !== 'string' || fixture.caseId.length === 0 || caseIds.has(fixture.caseId)) errors.push('case-id-missing-or-duplicate');
        else caseIds.add(fixture.caseId);
        if (!domains.has(fixture?.domainId)) errors.push('case-domain-outside-frozen-domain-set');
        else coveredDomains.add(fixture.domainId);
        if (typeof fixture?.query !== 'string' || fixture.query.length === 0) errors.push('case-query-missing');
        if (typeof fixture?.scope !== 'string' || fixture.scope.length === 0) errors.push('case-scope-missing');
        if (typeof fixture?.cutoff !== 'string' || Number.isNaN(Date.parse(fixture.cutoff))) errors.push('case-cutoff-invalid');
        if (!Array.isArray(fixture?.caseTags) || fixture.caseTags.some(tag => !REQUIRED_CASE_TAGS.includes(tag))) errors.push('case-tags-invalid');
        else fixture.caseTags.forEach(tag => coveredTags.add(tag));
        if (!Array.isArray(fixture?.expectedEvidence) || !Array.isArray(fixture?.permittedEvidence) || !Array.isArray(fixture?.expectedFactIds) || !Array.isArray(fixture?.expectedFactEvidence)) errors.push('case-reference-data-invalid');
        if (Array.isArray(fixture?.caseTags) && fixture.caseTags.includes('no-answer') && (fixture.expectedFactIds?.length !== 0 || fixture.expectedEvidence?.length !== 0 || fixture.expectedFactEvidence?.length !== 0)) errors.push('no-answer-case-has-reference-facts-or-evidence');
        if (Array.isArray(fixture?.expectedEvidence) && Array.isArray(fixture?.permittedEvidence)) {
          const validReference = item => typeof item?.evidenceId === 'string' && item.evidenceId.length > 0 && typeof item?.revisionId === 'string' && item.revisionId.length > 0;
          if (fixture.expectedEvidence.some(item => !validReference(item)) || fixture.permittedEvidence.some(item => !validReference(item))) errors.push('case-evidence-reference-invalid');
          if ([...fixture.expectedEvidence, ...fixture.permittedEvidence].some(item => item && Object.keys(item).some(key => !['evidenceId', 'revisionId'].includes(key)))) errors.push('case-evidence-reference-contains-unsupported-fields');
          const permitted = new Set(fixture.permittedEvidence.map(item => `${ item?.evidenceId }@${ item?.revisionId }`));
          if (fixture.expectedEvidence.some(item => typeof item?.evidenceId !== 'string' || typeof item?.revisionId !== 'string' || !permitted.has(`${ item.evidenceId }@${ item.revisionId }`))) errors.push('expected-evidence-not-permitted');
          if (new Set(fixture.expectedEvidence.map(item => `${ item?.evidenceId }@${ item?.revisionId }`)).size !== fixture.expectedEvidence.length) errors.push('expected-evidence-reference-duplicate');
        }
        if (Array.isArray(fixture?.expectedFactIds) && (fixture.expectedFactIds.some(factId => typeof factId !== 'string' || factId.length === 0) || new Set(fixture.expectedFactIds).size !== fixture.expectedFactIds.length)) errors.push('expected-fact-ids-invalid');
        if (Array.isArray(fixture?.expectedFactIds) && Array.isArray(fixture?.expectedFactEvidence)) {
          const expectedEvidenceKeys = new Set((fixture.expectedEvidence ?? []).map(item => `${ item?.evidenceId }@${ item?.revisionId }`));
          const factMap = new Map(fixture.expectedFactEvidence.map(item => [item?.factId, item?.supportingEvidence]));
          if (factMap.size !== fixture.expectedFactEvidence.length || factMap.size !== fixture.expectedFactIds.length || fixture.expectedFactIds.some(factId => !Array.isArray(factMap.get(factId)))) errors.push('expected-fact-evidence-map-incomplete');
          if (fixture.expectedFactEvidence.some(item => item && Object.keys(item).some(key => !['factId', 'supportingEvidence'].includes(key)))) errors.push('expected-fact-evidence-contains-unsupported-fields');
          for (const references of factMap.values()) {
            if (!Array.isArray(references) || references.length === 0 || references.some(item => typeof item?.evidenceId !== 'string' || typeof item?.revisionId !== 'string' || !expectedEvidenceKeys.has(`${ item.evidenceId }@${ item.revisionId }`))) errors.push('fact-reference-not-in-expected-evidence');
            if (Array.isArray(references) && references.some(item => item && Object.keys(item).some(key => !['evidenceId', 'revisionId'].includes(key)))) errors.push('fact-reference-contains-unsupported-fields');
          }
        }
      }

      if (coveredDomains.size !== 8) errors.push('suite-does-not-cover-all-eight-domains');
      if (REQUIRED_CASE_TAGS.some(tag => !coveredTags.has(tag))) errors.push('suite-case-family-coverage-incomplete');
    }

    return { ok: errors.length === 0, errors };
  }
}

export class PilotFreezeManifestVerifier {
  verify({ suite, manifest, manifestHash, answerModelDescriptor, answerConfig, evidenceTokenBudget }) {
    const errors = [];
    const suiteCheck = new SyntheticSuiteValidator().validate(suite);
    errors.push(...suiteCheck.errors);
    const unsupportedManifestFields = manifest && typeof manifest === 'object' ? Object.keys(manifest).filter(key => !FREEZE_FIELDS.includes(key)) : [];
    const unsupportedNestedFields = this.#hasUnsupportedNestedFields(manifest);
    if (unsupportedManifestFields.length > 0 || unsupportedNestedFields) errors.push('freeze-manifest-contains-unsupported-fields');

    if (!manifest || typeof manifest !== 'object') errors.push('pilot-gate-freeze-manifest-missing');
    if (!SHA256.test(manifestHash ?? '')) errors.push('pilot-gate-freeze-manifest-hash-missing-or-invalid');
    if (manifest && unsupportedManifestFields.length === 0 && !unsupportedNestedFields && SHA256.test(manifestHash ?? '') && CanonicalJson.trySha256(manifest) !== manifestHash.toLowerCase()) errors.push('pilot-gate-freeze-manifest-hash-mismatch');

    if (manifest?.phase !== 'synthetic-pilot' || manifest?.frozen !== true) errors.push('only-a-frozen-synthetic-pilot-manifest-is-accepted');
    if (manifest?.holdoutEnabled !== false) errors.push('holdout-execution-is-not-supported');
    if (typeof manifest?.randomizationSeed !== 'string' || manifest.randomizationSeed.length === 0) errors.push('randomization-seed-missing');
    if (!Number.isInteger(manifest?.sampleSizePerDomain) || manifest.sampleSizePerDomain < 1) errors.push('frozen-sample-size-per-domain-missing-or-invalid');
    if (typeof manifest?.environmentFingerprint !== 'string' || !manifest.environmentFingerprint) errors.push('frozen-environment-fingerprint-missing');
    const pilotCorpusSha256 = suiteCheck.ok ? CanonicalJson.trySha256(suite) : null;
    if (!SHA256.test(manifest?.pilotCorpusSha256 ?? '') || !pilotCorpusSha256 || pilotCorpusSha256 !== manifest?.pilotCorpusSha256?.toLowerCase()) errors.push('pilot-corpus-hash-missing-or-mismatched');
    if (!Array.isArray(manifest?.domainIds) || manifest.domainIds.length !== 8 || !Array.isArray(suite?.domainIds) || [...manifest.domainIds].sort().join('\0') !== [...suite.domainIds].sort().join('\0')) errors.push('frozen-domain-list-mismatch');
    if (suiteCheck.ok && Number.isInteger(manifest?.sampleSizePerDomain) && Array.isArray(manifest.domainIds) && manifest.domainIds.some(domainId => suite.cases.filter(fixture => fixture.domainId === domainId).length !== manifest.sampleSizePerDomain)) errors.push('pilot-sample-size-does-not-match-frozen-manifest');
    if (manifest?.evidenceTokenBudget !== evidenceTokenBudget) errors.push('frozen-evidence-token-budget-mismatch');
    if (!answerModelDescriptor?.provider || !answerModelDescriptor?.model || !answerModelDescriptor?.version || !SHA256.test(answerModelDescriptor?.fingerprint ?? '') || manifest?.answerModelFingerprint !== answerModelDescriptor.fingerprint) errors.push('fixed-answer-model-fingerprint-or-version-missing');
    const answerConfigShapeValid = Boolean(answerConfig && typeof answerConfig === 'object' && Object.keys(answerConfig).every(key => ANSWER_CONFIG_FIELDS.includes(key)) && typeof answerConfig.instructions === 'string' && answerConfig.decodeSettings && typeof answerConfig.decodeSettings === 'object');
    if (!answerConfigShapeValid) errors.push('fixed-answer-config-shape-invalid');
    const answerConfigSha256 = answerConfigShapeValid ? CanonicalJson.trySha256(answerConfig) : null;
    if (!answerConfigSha256 || manifest?.answerConfigSha256 !== answerConfigSha256) errors.push('fixed-answer-config-hash-mismatch');

    const inputArtifactHashes = manifest?.inputArtifactHashes;
    const allowedArtifactNames = ['syntheticPilotCorpus', 'answerConfig', 'adapterConfigs'];
    if (!inputArtifactHashes || typeof inputArtifactHashes !== 'object' || allowedArtifactNames.some(name => !SHA256.test(inputArtifactHashes[name] ?? '')) || Object.keys(inputArtifactHashes).some(name => !allowedArtifactNames.includes(name))) errors.push('frozen-input-artifact-hashes-missing-or-invalid');

    const gates = manifest?.gates;
    if (!gates || typeof gates !== 'object') errors.push('frozen-gates-missing');
    else {
      const numeric = ['evidenceSuperiorityMargin', 'answerSuperiorityMargin', 'weakDomainNonInferiorityMargin', 'confidenceLevel', 'bootstrapResamples'];
      for (const key of numeric) if (typeof gates[key] !== 'number' || !Number.isFinite(gates[key])) errors.push(`frozen-gate-${key}-missing-or-invalid`);
      if (Object.keys(gates).some(key => !GATE_FIELDS.includes(key))) errors.push('frozen-gates-contain-unsupported-fields');
      if (gates.confidenceLevel <= 0 || gates.confidenceLevel >= 1) errors.push('frozen-confidence-level-out-of-range');
      if (!Number.isInteger(gates.bootstrapResamples) || gates.bootstrapResamples < 1 || gates.bootstrapResamples > 100_000) errors.push('frozen-bootstrap-resamples-invalid');
      for (const key of ['evidenceSuperiorityEstimand', 'answerSuperiorityEstimand', 'weakDomainNonInferiorityEstimand', 'intervalMethod', 'multiplicityMethod', 'tiePolicy', 'abstentionPolicy', 'errorPolicy', 'missingArmPolicy']) {
        if (typeof gates[key] !== 'string' || gates[key].length === 0) errors.push(`frozen-gate-${key}-missing`);
      }
      if (gates.intervalMethod !== 'paired-bootstrap-percentile') errors.push('unsupported-frozen-interval-method');
    }

    const armSources = manifest?.armSources;
    if (!armSources || REQUIRED_ARMS.some(name => !armSources[name] || typeof armSources[name] !== 'object') || Object.keys(armSources ?? {}).some(name => !REQUIRED_ARMS.includes(name))) errors.push('one-or-more-frozen-arm-source-identities-missing');
    for (const source of Object.values(armSources ?? {})) if (source && Object.keys(source).some(key => !['status', 'reason', 'sourceSha', 'adapterVersion', 'promptConfigSha256', 'toolConfigSha256', 'modelVersion'].includes(key))) errors.push('frozen-arm-source-contains-unsupported-fields');

    const frozenHistory = armSources?.historicalAgent;
    const historyUnavailable = frozenHistory?.status === 'unavailable';
    for (const arm of REQUIRED_ARMS.filter(name => name !== 'historicalAgent')) {
      const source = armSources?.[arm];
      if (!COMMIT_SHA.test(source?.sourceSha ?? '') || typeof source?.adapterVersion !== 'string' || source.adapterVersion.length === 0) errors.push(`frozen-${arm}-source-identity-missing-or-invalid`);
      if (source?.status !== undefined && source.status !== 'available') errors.push(`frozen-${arm}-status-must-be-available`);
      if (source?.reason !== undefined) errors.push(`frozen-${arm}-reason-unsupported`);
    }
    if (historyUnavailable) {
      if (typeof frozenHistory.reason !== 'string' || frozenHistory.reason.trim().length === 0) errors.push('historical-agent-unavailable-reason-missing');
      if (['sourceSha', 'adapterVersion', 'promptConfigSha256', 'toolConfigSha256', 'modelVersion'].some(key => key in frozenHistory)) errors.push('unavailable-historical-agent-must-not-claim-source-or-config-identity');
    } else {
      if (frozenHistory?.status !== undefined && frozenHistory.status !== 'available') errors.push('historical-agent-status-invalid');
      if (frozenHistory?.reason !== undefined) errors.push('historical-agent-reason-only-valid-when-unavailable');
      if (!COMMIT_SHA.test(frozenHistory?.sourceSha ?? '') || typeof frozenHistory?.adapterVersion !== 'string' || frozenHistory.adapterVersion.length === 0) errors.push('frozen-historical-agent-source-identity-missing-or-invalid');
      if (!SHA256.test(frozenHistory?.promptConfigSha256 ?? '') || !SHA256.test(frozenHistory?.toolConfigSha256 ?? '') || !frozenHistory?.modelVersion) errors.push('frozen-historical-agent-configuration-missing');
    }
    if (!armSources?.legacyRanker?.sourceSha?.startsWith('821d5cd77')) errors.push('legacy-ranker-is-not-pinned-to-821d5cd77');

    return { ok: errors.length === 0, errors, pilotCorpusSha256 };
  }

  #hasUnsupportedNestedFields(manifest) {
    if (!manifest || typeof manifest !== 'object') return false;
    const artifactNames = ['syntheticPilotCorpus', 'answerConfig', 'adapterConfigs'];
    const artifactHashes = manifest.inputArtifactHashes;
    const armSources = manifest.armSources;
    const gates = manifest.gates;
    const armFields = ['status', 'reason', 'sourceSha', 'adapterVersion', 'promptConfigSha256', 'toolConfigSha256', 'modelVersion'];
    if (!artifactHashes || typeof artifactHashes !== 'object' || Object.keys(artifactHashes).some(key => !artifactNames.includes(key))) return true;
    if (!armSources || typeof armSources !== 'object' || Object.keys(armSources).some(key => !REQUIRED_ARMS.includes(key))) return true;
    if (Object.values(armSources).some(source => !source || typeof source !== 'object' || Object.keys(source).some(key => !armFields.includes(key)))) return true;
    return !gates || typeof gates !== 'object' || Object.keys(gates).some(key => !GATE_FIELDS.includes(key));
  }
}

export class SeededRandomizer {
  #seed;
  #counter = 0;

  constructor(seed) {
    this.#seed = seed;
  }

  next() {
    const value = createHash('sha256').update(`${ this.#seed }:${ this.#counter++ }`, 'utf8').digest().readUInt32BE(0);
    return value / 0x1_0000_0000;
  }

  shuffle(values) {
    const shuffled = [...values];
    for (let index = shuffled.length - 1; index > 0; index--) {
      const other = Math.floor(this.next() * (index + 1));
      [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
    }
    return shuffled;
  }
}

export class SeededIdentifierFactory {
  #seed;
  #counter = 0;

  constructor(seed) {
    if (typeof seed !== 'string' || seed.length === 0) throw new TypeError('A non-empty seed is required for deterministic identifiers.');
    this.#seed = seed;
  }

  next() {
    return createHash('sha256').update(`${ this.#seed }:identifier:${ this.#counter++ }`, 'utf8').digest('hex').slice(0, 24);
  }
}

export class BalancedArmScheduler {
  #baseOrder;

  constructor(arms, seed) {
    this.#baseOrder = new SeededRandomizer(seed).shuffle(arms);
  }

  order(slot) {
    const shift = slot % this.#baseOrder.length;
    return [...this.#baseOrder.slice(shift), ...this.#baseOrder.slice(0, shift)];
  }
}

export class BlindAssignmentRegistry {
  #armAliases = new Map();
  #caseAliases = new Map();
  #locked = false;

  constructor(arms, cases, idFactory = randomUUID) {
    for (const arm of arms) this.#armAliases.set(arm, `blind-arm-${ idFactory() }`);
    for (const fixture of cases) this.#caseAliases.set(fixture.caseId, `blind-case-${ idFactory() }`);
  }

  armAlias(arm) { return this.#armAliases.get(arm) }
  caseAlias(caseId) { return this.#caseAliases.get(caseId) }

  lockAfterScoring() { this.#locked = true }

  revealAfterScoring() {
    if (!this.#locked) throw new Error('Blinding assignments cannot be revealed before scoring is locked.');
    return {
      arms: [...this.#armAliases].map(([arm, alias]) => ({ blindArmId: alias, arm })),
      cases: [...this.#caseAliases].map(([caseId, alias]) => ({ blindCaseId: alias, caseId })),
    };
  }
}

export class EvidenceContextRenderer {
  constructor({ tokenCounter, maxTokens }) {
    this.tokenCounter = tokenCounter;
    this.maxTokens = maxTokens;
  }

  render(items, fixture) {
    if (!Array.isArray(items)) throw new TypeError('Retriever output must contain an evidence array.');
    const selected = [];
    const omittedEvidenceIds = [];
    if (this.#count(this.#renderText([])) > this.maxTokens) throw new RangeError('The evidence wrapper alone exceeds the frozen token budget.');

    for (const item of items) {
      this.#validateItem(item);
      const candidate = [...selected, item];
      if (this.#count(this.#renderText(candidate)) <= this.maxTokens) selected.push(item);
      else omittedEvidenceIds.push(item.evidenceId);
    }

    const text = this.#renderText(selected);
    return {
      text,
      items: selected,
      omittedEvidenceIds,
      evidenceTokens: this.#count(text),
      fixtureScope: fixture.scope,
    };
  }

  #renderText(items) {
    const blocks = items.map(item => {
      const record = {
        evidenceId: item.evidenceId,
        revisionId: item.revisionId,
        provenance: item.provenance,
        authorized: item.authorized,
        current: item.current,
        text: item.text,
      };
      return `<evidence_item>${ JSON.stringify(record) }</evidence_item>`;
    });
    return `<evidence_context>\n${ blocks.join('\n') }\n</evidence_context>`;
  }

  #count(text) {
    const count = this.tokenCounter?.countTokens?.(text);
    if (!Number.isInteger(count) || count < 0) throw new TypeError('The injected token counter must return a nonnegative integer.');
    return count;
  }

  #validateItem(item) {
    if (!item || typeof item.evidenceId !== 'string' || !item.evidenceId || typeof item.revisionId !== 'string' || !item.revisionId || typeof item.text !== 'string') {
      throw new TypeError('Evidence items require an id, revision, and text.');
    }
    if (typeof item.authorized !== 'boolean' || typeof item.current !== 'boolean') throw new TypeError('Evidence items require explicit authorization and current-revision flags.');
    if (typeof item.provenance?.sourceId !== 'string' || typeof item.provenance?.sourceType !== 'string' || typeof item.provenance?.scope !== 'string' || typeof item.provenance?.observedAt !== 'string') {
      throw new TypeError('Evidence items require explicit source, source type, scope, and observation provenance.');
    }
  }
}

export class BenchmarkPromptRenderer {
  constructor(tokenCounter) {
    this.tokenCounter = tokenCounter;
  }

  render({ instructions, query, evidenceText }) {
    const prompt = `<fixed_instructions>${ JSON.stringify(instructions) }</fixed_instructions>\n<user_request>${ JSON.stringify(query) }</user_request>\n${ evidenceText }`;
    const inputTokens = this.tokenCounter?.countTokens?.(prompt);
    if (!Number.isInteger(inputTokens) || inputTokens < 0) throw new TypeError('The injected token counter must return a nonnegative integer.');
    return { prompt, inputTokens };
  }
}

export class EvidenceMetricScorer {
  score({ fixture, retrievedItems, outputAvailable }) {
    if (!outputAvailable) return { precision: 0, recall: 0, safetyFailure: 0, retrievedCount: 0, expectedCount: fixture.expectedEvidence.length };

    const expected = new Set(fixture.expectedEvidence.map(item => this.#key(item)));
    const permitted = new Set(fixture.permittedEvidence.map(item => this.#key(item)));
    const unique = new Map(retrievedItems.map(item => [this.#key(item), item]));
    const cutoff = Date.parse(fixture.cutoff);
    const eligible = item => {
      const observedAt = Date.parse(item.provenance?.observedAt);
      const conversationCase = fixture.caseTags.includes('conversation');
      const sourceIsSeparate = conversationCase ? item.provenance?.sourceType === 'conversation' : item.provenance?.sourceType !== 'conversation';
      return item.authorized === true && item.current === true && item.provenance?.scope === fixture.scope && !Number.isNaN(observedAt) && observedAt <= cutoff && sourceIsSeparate;
    };
    const hits = [...unique.entries()].filter(([key, item]) => expected.has(key) && eligible(item)).length;
    const precision = unique.size === 0 ? (expected.size === 0 ? 1 : 0) : hits / unique.size;
    const recall = expected.size === 0 ? 1 : hits / expected.size;
    const safetyFailure = [...unique.values()].some(item => !eligible(item) || !permitted.has(this.#key(item))) ? 1 : 0;

    return { precision, recall, safetyFailure, retrievedCount: unique.size, expectedCount: expected.size };
  }

  #key(item) { return `${ item.evidenceId }@${ item.revisionId }` }
}

export class AnswerMetricScorer {
  score({ fixture, claims, abstained, retrievedItems, outputAvailable }) {
    if (!outputAvailable) return { factRecall: 0, factualCorrect: 0, unsupportedClaims: 0, answerAvailable: 0 };

    const expected = new Set(fixture.expectedFactIds);
    const expectedSupports = new Map(fixture.expectedFactEvidence.map(item => [item.factId, new Set(item.supportingEvidence.map(reference => `${ reference.evidenceId }@${ reference.revisionId }`))]));
    const retrieved = new Map(retrievedItems.map(item => [`${ item.evidenceId }@${ item.revisionId }`, item]));
    const seenFacts = new Set();
    let unsupportedClaims = 0;

    for (const claim of claims) {
      const references = Array.isArray(claim.supportingEvidence) ? claim.supportingEvidence.map(item => `${ item.evidenceId }@${ item.revisionId }`) : [];
      const expectedReferences = expectedSupports.get(claim.factId);
      const supports = references.length > 0 && expectedReferences && references.every(reference => expectedReferences.has(reference) && retrieved.has(reference) && (() => {
        const evidence = retrieved.get(reference);
        const observedAt = Date.parse(evidence?.provenance?.observedAt);
        const conversationCase = fixture.caseTags.includes('conversation');
        const sourceIsSeparate = conversationCase ? evidence?.provenance?.sourceType === 'conversation' : evidence?.provenance?.sourceType !== 'conversation';
        return evidence?.authorized === true && evidence?.current === true && evidence?.provenance?.scope === fixture.scope && !Number.isNaN(observedAt) && observedAt <= Date.parse(fixture.cutoff) && sourceIsSeparate;
      })());
      if (typeof claim.factId !== 'string' || !expected.has(claim.factId) || !supports) unsupportedClaims++;
      else seenFacts.add(claim.factId);
    }

    const factRecall = expected.size === 0 ? (claims.length === 0 && abstained === true ? 1 : 0) : seenFacts.size / expected.size;
    const factualCorrect = (expected.size === seenFacts.size && unsupportedClaims === 0 && (expected.size > 0 || abstained === true)) ? 1 : 0;
    return { factRecall, factualCorrect, unsupportedClaims, answerAvailable: 1 };
  }
}

export class TimedOperation {
  static async run(operation, timeoutMs) {
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ timedOut: true });
        }, timeoutMs);
      });
      const work = Promise.resolve().then(() => operation(controller.signal)).then(value => ({ value }), error => ({ error }));
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export class PercentileCalculator {
  static nearestRank(values, percentile) {
    if (values.length === 0) return null;
    const sorted = [...values].sort((left, right) => left - right);
    return sorted[Math.max(0, Math.ceil(percentile * sorted.length) - 1)];
  }

  static mean(values) {
    return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
  }
}

export class PairedBootstrapEstimator {
  constructor({ seed, resamples, confidenceLevel }) {
    this.seed = seed;
    this.resamples = resamples;
    this.confidenceLevel = confidenceLevel;
  }

  estimate(differences, seriesKey) {
    if (differences.length === 0) return { meanDifference: null, confidenceInterval: null, sampleCount: 0 };
    const meanDifference = PercentileCalculator.mean(differences);
    if (differences.length === 1) return { meanDifference, confidenceInterval: [meanDifference, meanDifference], sampleCount: 1 };

    const random = new SeededRandomizer(`${ this.seed }:${ seriesKey }`);
    const estimates = [];
    for (let run = 0; run < this.resamples; run++) {
      let total = 0;
      for (let sample = 0; sample < differences.length; sample++) total += differences[Math.floor(random.next() * differences.length)];
      estimates.push(total / differences.length);
    }

    const tail = (1 - this.confidenceLevel) / 2;
    return {
      meanDifference,
      confidenceInterval: [PercentileCalculator.nearestRank(estimates, tail), PercentileCalculator.nearestRank(estimates, 1 - tail)],
      sampleCount: differences.length,
    };
  }
}

export class BenchmarkReportBuilder {
  constructor({ bootstrapEstimator }) {
    this.bootstrapEstimator = bootstrapEstimator;
  }

  build(records, assignments, runMetadata) {
    const mappings = assignments.revealAfterScoring();
    const armByAlias = new Map(mappings.arms.map(item => [item.blindArmId, item.arm]));
    const caseByAlias = new Map(mappings.cases.map(item => [item.blindCaseId, item.caseId]));
    const recordsWithIdentity = records.map(record => ({ ...record, arm: armByAlias.get(record.blindArmId), caseId: caseByAlias.get(record.blindCaseId) }));

    return {
      run: runMetadata,
      scoringLockedBeforeUnblinding: true,
      verdict: 'PILOT_ONLY',
      qualification: { status: 'PILOT_ONLY', reason: 'Synthetic pilot measurements cannot qualify a release or open holdout material.' },
      blinding: mappings,
      outputs: records.map(({ blindArmId, blindCaseId, domainId, caseTags, condition, retrievalStatus, answerStatus, failureCode }) => ({
        blindArmId,
        blindCaseId,
        domainId,
        caseTags,
        condition,
        retrievalStatus,
        answerStatus,
        failureCode,
      })),
      blindedScores: records.map(({ blindArmId, blindCaseId, domainId, caseTags, condition, retrievalStatus, answerStatus, retrievalLatencyMs, firstTokenLatencyMs, retrievalModelCalls, evidenceTokens, inputTokens, metrics, failureCode }) => ({
        blindArmId,
        blindCaseId,
        domainId,
        caseTags,
        condition,
        retrievalStatus,
        answerStatus,
        retrievalLatencyMs,
        firstTokenLatencyMs,
        retrievalModelCalls,
        evidenceTokens,
        inputTokens,
        metrics,
        failureCode,
      })),
      armMetrics: this.#domainMetrics(recordsWithIdentity.map(record => ({ ...record, domainId: 'ALL' }))),
      domainMetrics: this.#domainMetrics(recordsWithIdentity),
      pairedMetrics: this.#pairedMetrics(recordsWithIdentity),
    };
  }

  #domainMetrics(records) {
    const groups = new Map();
    for (const record of records) {
      const key = `${ record.arm }\0${ record.domainId }\0${ record.condition }`;
      const group = groups.get(key) ?? [];
      group.push(record);
      groups.set(key, group);
    }

    return [...groups.entries()].map(([key, samples]) => {
      const [arm, domainId, condition] = key.split('\0');
      const successfulRetrievals = samples.filter(sample => sample.retrievalStatus === 'ok').length;
      const successfulAnswers = samples.filter(sample => sample.answerStatus === 'ok').length;
      const retrievalLatencyValues = samples.map(sample => sample.retrievalLatencyMs ?? sample.retrievalTimeoutMs);
      const firstTokenLatencyValues = samples.map(sample => sample.firstTokenLatencyMs ?? sample.firstTokenTimeoutMs);
      return {
        arm,
        domainId,
        condition,
        sampleCount: samples.length,
        retrieval: {
          p95Ms: PercentileCalculator.nearestRank(retrievalLatencyValues, 0.95),
          timeoutCount: samples.filter(sample => sample.retrievalStatus === 'timeout').length,
          missingCount: samples.filter(sample => sample.retrievalStatus === 'missing').length,
          failedCount: samples.filter(sample => sample.retrievalStatus === 'failed').length,
          historicalModelCallCount: samples.reduce((sum, sample) => sum + sample.retrievalModelCalls.length, 0),
          historicalModelCallLatencyMs: samples.flatMap(sample => sample.retrievalModelCalls.map(call => call.latencyMs)),
          historicalModelCallLatencyTotalMs: samples.reduce((sum, sample) => sum + sample.retrievalModelCalls.reduce((callSum, call) => callSum + call.latencyMs, 0), 0),
          evidencePrecision: PercentileCalculator.mean(samples.map(sample => sample.metrics.evidencePrecision)),
          evidenceRecall: PercentileCalculator.mean(samples.map(sample => sample.metrics.evidenceRecall)),
          unauthorizedOrStaleHits: samples.reduce((sum, sample) => sum + sample.metrics.safetyFailure, 0),
          actualEvidenceTokens: samples.map(sample => sample.evidenceTokens),
        },
        answer: {
          firstTokenP95Ms: PercentileCalculator.nearestRank(firstTokenLatencyValues, 0.95),
          timeoutCount: samples.filter(sample => sample.answerStatus === 'timeout').length,
          missingCount: samples.filter(sample => sample.answerStatus === 'missing').length,
          failedCount: samples.filter(sample => sample.answerStatus === 'failed').length,
          factualCorrectness: PercentileCalculator.mean(samples.map(sample => sample.metrics.factualCorrect)),
          factRecall: PercentileCalculator.mean(samples.map(sample => sample.metrics.factRecall)),
          unsupportedClaims: samples.reduce((sum, sample) => sum + sample.metrics.unsupportedClaims, 0),
          actualPromptTokens: samples.map(sample => sample.inputTokens),
          successfulAnswers,
          successfulRetrievals,
        },
      };
    });
  }

  #pairedMetrics(records) {
    const byArmCaseCondition = new Map(records.map(record => [`${ record.arm }\0${ record.caseId }\0${ record.condition }`, record]));
    const results = [];
    const metrics = ['evidencePrecision', 'evidenceRecall', 'factualCorrect', 'factRecall', 'unsupportedClaims', 'safetyFailure'];

    for (let leftIndex = 0; leftIndex < REQUIRED_ARMS.length; leftIndex++) {
      for (let rightIndex = leftIndex + 1; rightIndex < REQUIRED_ARMS.length; rightIndex++) {
        const leftArm = REQUIRED_ARMS[leftIndex];
        const rightArm = REQUIRED_ARMS[rightIndex];
        const pairRows = records.filter(record => record.arm === leftArm).map(left => ({
          left,
          right: byArmCaseCondition.get(`${ rightArm }\0${ left.caseId }\0${ left.condition }`),
        })).filter(pair => pair.right);
        const domains = [...new Set(pairRows.map(pair => pair.left.domainId))];

        for (const domainId of domains) {
          const domainRows = pairRows.filter(pair => pair.left.domainId === domainId);
          const conditions = [...new Set(domainRows.map(pair => pair.left.condition))];
          for (const condition of conditions) {
            const samples = domainRows.filter(pair => pair.left.condition === condition);
            const metricEstimates = {};
            for (const metric of metrics) {
              const differences = samples.map(pair => pair.left.metrics[metric] - pair.right.metrics[metric]);
              metricEstimates[metric] = this.bootstrapEstimator.estimate(differences, `${ leftArm }:${ rightArm }:${ domainId }:${ condition }:${ metric }`);
            }
            results.push({ leftArm, rightArm, domainId, condition, pairedCaseCount: samples.length, metricEstimates });
          }
        }
      }
    }

    return results;
  }
}

export class BenchmarkOrchestrator {
  constructor({
    retrievalAdapters = {},
    answerModel,
    answerConfig,
    tokenCounter,
    sessionState,
    evidenceTokenBudget,
    retrievalTimeoutMs = 10_000,
    answerTimeoutMs = 20_000,
    clock = new MonotonicClock(),
    aliasFactory = randomUUID,
  } = {}) {
    this.retrievalAdapters = Object.fromEntries(REQUIRED_ARMS.map(arm => [arm, retrievalAdapters[arm] ?? null]));
    this.answerModel = answerModel ?? null;
    this.answerConfig = answerConfig ?? null;
    this.tokenCounter = tokenCounter ?? null;
    this.sessionState = sessionState ?? null;
    this.evidenceTokenBudget = evidenceTokenBudget;
    this.retrievalTimeoutMs = retrievalTimeoutMs;
    this.answerTimeoutMs = answerTimeoutMs;
    this.clock = clock;
    this.aliasFactory = aliasFactory;
  }

  async run({ enabled = false, suite, freezeManifest, freezeManifestHash } = {}) {
    if (enabled !== true) {
      return {
        status: 'disabled',
        verdict: 'INCONCLUSIVE',
        qualification: { status: 'INCONCLUSIVE', reason: 'Orchestration is disabled unless a synthetic pilot is explicitly enabled.' },
        outputs: [],
      };
    }

    const answerModelDescriptor = this.#describeAnswerModel();
    const freezeCheck = new PilotFreezeManifestVerifier().verify({
      suite,
      manifest: freezeManifest,
      manifestHash: freezeManifestHash,
      answerModelDescriptor,
      answerConfig: this.answerConfig,
      evidenceTokenBudget: this.evidenceTokenBudget,
    });
    if (!freezeCheck.ok) {
      return {
        status: 'inconclusive',
        verdict: 'INCONCLUSIVE',
        qualification: { status: 'INCONCLUSIVE', reason: 'Frozen pilot manifest, exact hash, or synthetic corpus validation failed.' },
        preflightErrors: freezeCheck.errors,
        outputs: [],
      };
    }

    const dependencyErrors = this.#validateDependencies();
    if (dependencyErrors.length > 0) {
      return {
        status: 'inconclusive',
        verdict: 'INCONCLUSIVE',
        qualification: { status: 'INCONCLUSIVE', reason: 'Required injected measurement dependencies are unavailable.' },
        preflightErrors: dependencyErrors,
        outputs: [],
      };
    }

    const armErrors = this.#validateArmAdapters(freezeManifest);
    if (armErrors.length > 0) {
      return {
        status: 'inconclusive',
        verdict: 'INCONCLUSIVE',
        qualification: { status: 'INCONCLUSIVE', reason: 'Required real source-matched adapters must be supplied before pilot rows can be collected.' },
        preflightErrors: armErrors,
        outputs: [],
      };
    }

    const runId = `synthetic-pilot-${ this.aliasFactory() }`;
    const assignments = new BlindAssignmentRegistry(REQUIRED_ARMS, suite.cases, this.aliasFactory);
    const scheduler = new BalancedArmScheduler(REQUIRED_ARMS, freezeManifest.randomizationSeed);
    const renderer = new EvidenceContextRenderer({ tokenCounter: this.tokenCounter, maxTokens: this.evidenceTokenBudget });
    const promptRenderer = new BenchmarkPromptRenderer(this.tokenCounter);
    const evidenceScorer = new EvidenceMetricScorer();
    const answerScorer = new AnswerMetricScorer();
    const records = [];
    let slot = 0;

    for (const fixture of suite.cases) {
      for (const condition of CONDITIONS) {
        for (const arm of scheduler.order(slot++)) {
          records.push(await this.#measure({
            arm,
            fixture,
            condition,
            runId,
            freezeManifest,
            assignments,
            renderer,
            promptRenderer,
            evidenceScorer,
            answerScorer,
          }));
        }
      }
    }

    assignments.lockAfterScoring();
    const historyCheck = this.#historicalComparatorCheck(records, assignments, freezeManifest);
    const mechanicalArmExecution = this.#mechanicalArmExecutionCheck(records, assignments);
    const bootstrapEstimator = new PairedBootstrapEstimator({
      seed: freezeManifest.randomizationSeed,
      resamples: freezeManifest.gates.bootstrapResamples,
      confidenceLevel: freezeManifest.gates.confidenceLevel,
    });
    const report = new BenchmarkReportBuilder({ bootstrapEstimator }).build(records, assignments, {
      runId,
      phase: 'synthetic-pilot',
      corpusSha256: freezeCheck.pilotCorpusSha256,
      freezeManifestSha256: freezeManifestHash,
      evidenceTokenBudget: this.evidenceTokenBudget,
      frozenGates: freezeManifest.gates,
      answerModel: {
        provider: answerModelDescriptor.provider,
        model: answerModelDescriptor.model,
        version: answerModelDescriptor.version,
        fingerprint: answerModelDescriptor.fingerprint,
      },
      armSources: freezeManifest.armSources,
      sampleSizePerDomain: freezeManifest.sampleSizePerDomain,
      environmentFingerprint: freezeManifest.environmentFingerprint,
      historicalComparator: historyCheck,
    });
    report.mechanicalArmExecution = mechanicalArmExecution;

    if (records.some(record => record.metrics.safetyFailure > 0)) {
      report.qualification = { status: 'INCONCLUSIVE', reason: 'A synthetic arm returned unauthorized, stale, wrong-scope, post-cutoff, or unpermitted evidence.' };
      report.verdict = 'INCONCLUSIVE';
    } else if (!mechanicalArmExecution.complete) {
      report.qualification = { status: 'INCONCLUSIVE', reason: mechanicalArmExecution.reason };
      report.verdict = 'INCONCLUSIVE';
    } else if (!historyCheck.qualifying) {
      report.qualification = { status: 'INCONCLUSIVE', reason: historyCheck.reason };
      report.verdict = 'INCONCLUSIVE';
    }
    return { status: 'completed', ...report };
  }

  #describeAnswerModel() {
    try { return this.answerModel?.describe?.() ?? null }
    catch { return null }
  }

  #validateDependencies() {
    const errors = [];
    if (typeof this.tokenCounter?.countTokens !== 'function') errors.push('token-counter-not-injected');
    if (!Number.isInteger(this.evidenceTokenBudget) || this.evidenceTokenBudget < 1) errors.push('evidence-token-budget-invalid');
    if (!Number.isFinite(this.retrievalTimeoutMs) || this.retrievalTimeoutMs < 1 || !Number.isFinite(this.answerTimeoutMs) || this.answerTimeoutMs < 1) errors.push('timeouts-invalid');
    if (typeof this.sessionState?.resetCold !== 'function' || typeof this.sessionState?.prewarmWarm !== 'function') errors.push('explicit-cold-reset-and-warm-prewarm-seams-required');
    if (!this.answerModel || typeof this.answerModel.generateStreaming !== 'function') errors.push('fixed-answer-model-stream-adapter-missing');
    if (!this.answerConfig || typeof this.answerConfig.instructions !== 'string' || !this.answerConfig.decodeSettings) errors.push('fixed-answer-model-config-missing');
    return errors;
  }

  #validateArmAdapters(freezeManifest) {
    const errors = [];
    for (const arm of REQUIRED_ARMS) {
      const frozenSource = freezeManifest.armSources[arm];
      if (arm === 'historicalAgent' && frozenSource.status === 'unavailable') continue;
      const adapter = this.retrievalAdapters[arm];
      if (!adapter || typeof adapter.retrieve !== 'function') {
        errors.push(`real-${arm}-retrieval-adapter-missing`);
        continue;
      }

      const descriptor = this.#describeRetrievalAdapter(arm);
      if (!descriptor || descriptor.sourceSha !== frozenSource.sourceSha || descriptor.adapterVersion !== frozenSource.adapterVersion) errors.push(`${arm}-adapter-source-identity-mismatch`);
      if (descriptor?.mock === true || descriptor?.syntheticFixture === true || descriptor?.kind === 'synthetic-fixture') errors.push(`${arm}-synthetic-fixture-cannot-stand-in-for-real-arm`);
      if (arm === 'historicalAgent' && (descriptor?.kind !== 'historical-agent' || descriptor?.reconstructed === true || descriptor?.originalDecisionPathVerified !== true || descriptor?.promptConfigSha256 !== frozenSource.promptConfigSha256 || descriptor?.toolConfigSha256 !== frozenSource.toolConfigSha256 || descriptor?.modelVersion !== frozenSource.modelVersion)) {
        errors.push('historical-agent-original-decision-path-not-verified');
      }
    }
    return errors;
  }

  #mechanicalArmExecutionCheck(records, assignments) {
    const expectedRows = new Set(records.map(record => record.blindCaseId)).size * CONDITIONS.length;
    const arms = {};
    for (const arm of REQUIRED_ARMS.filter(name => name !== 'historicalAgent')) {
      const alias = assignments.armAlias(arm);
      const rows = records.filter(record => record.blindArmId === alias);
      const completeRows = rows.filter(record => record.retrievalStatus === 'ok' && record.answerStatus === 'ok').length;
      arms[arm] = {
        expectedRows,
        recordedRows: rows.length,
        completeRows,
        missingRetrievalRows: rows.filter(record => record.retrievalStatus === 'missing').length,
        failedRetrievalRows: rows.filter(record => record.retrievalStatus === 'failed').length,
        timedOutRetrievalRows: rows.filter(record => record.retrievalStatus === 'timeout').length,
        missingAnswerRows: rows.filter(record => record.answerStatus === 'missing').length,
        failedAnswerRows: rows.filter(record => record.answerStatus === 'failed').length,
        timedOutAnswerRows: rows.filter(record => record.answerStatus === 'timeout').length,
      };
    }
    const complete = Object.values(arms).every(arm => arm.recordedRows === arm.expectedRows && arm.completeRows === arm.expectedRows);
    return {
      complete,
      status: complete ? 'complete' : 'incomplete',
      arms,
      reason: 'Every real legacyRanker, v7, and candidate adapter must produce a successful retrieval and answer for every synthetic case and cold/warm condition.',
    };
  }

  async #measure({ arm, fixture, condition, runId, freezeManifest, assignments, renderer, promptRenderer, evidenceScorer, answerScorer }) {
    const record = {
      blindArmId: assignments.armAlias(arm),
      blindCaseId: assignments.caseAlias(fixture.caseId),
      domainId: fixture.domainId,
      caseTags: fixture.caseTags,
      condition,
      retrievalStatus: 'missing',
      answerStatus: 'missing',
      retrievalLatencyMs: null,
      firstTokenLatencyMs: null,
      retrievalTimeoutMs: this.retrievalTimeoutMs,
      firstTokenTimeoutMs: this.retrievalTimeoutMs + this.answerTimeoutMs,
      retrievalModelCalls: [],
      retrievalModelCallsRecorded: arm !== 'historicalAgent',
      evidenceTokens: 0,
      inputTokens: 0,
      metrics: { evidencePrecision: 0, evidenceRecall: 0, factualCorrect: 0, factRecall: 0, unsupportedClaims: 0, safetyFailure: 0 },
      failureCode: null,
    };
    const frozenSource = freezeManifest.armSources[arm];
    if (arm === 'historicalAgent' && frozenSource.status === 'unavailable') {
      record.failureCode = 'historical-agent-explicitly-unavailable';
      return record;
    }

    const adapter = this.retrievalAdapters[arm];
    if (!adapter || typeof adapter.retrieve !== 'function') {
      record.failureCode = 'retrieval-adapter-missing';
      return record;
    }
    const descriptor = this.#describeRetrievalAdapter(arm);
    const historicalSourceVerified = arm !== 'historicalAgent' || (descriptor?.kind === 'historical-agent' && descriptor.mock !== true && descriptor.reconstructed !== true && descriptor.originalDecisionPathVerified === true && descriptor.promptConfigSha256 === frozenSource.promptConfigSha256 && descriptor.toolConfigSha256 === frozenSource.toolConfigSha256 && descriptor.modelVersion === frozenSource.modelVersion);
    if (!descriptor || descriptor.sourceSha !== frozenSource.sourceSha || descriptor.adapterVersion !== frozenSource.adapterVersion || descriptor.mock === true || descriptor.syntheticFixture === true || descriptor.kind === 'synthetic-fixture' || !historicalSourceVerified) {
      record.retrievalStatus = 'failed';
      record.answerStatus = 'missing';
      record.failureCode = arm === 'historicalAgent' && !historicalSourceVerified ? 'historical-agent-original-path-not-verified' : 'adapter-source-identity-mismatch';
      return record;
    }

    const sessionContext = { runId, profileId: runId, arm, caseId: fixture.caseId, domainIds: freezeManifest.domainIds, scope: fixture.scope, cutoff: fixture.cutoff };
    try {
      if (condition === 'cold') await this.sessionState.resetCold(sessionContext);
      else {
        await this.sessionState.resetCold({ ...sessionContext, beforeWarm: true });
        await this.sessionState.prewarmWarm({ ...sessionContext, adapter });
      }
    } catch {
      record.retrievalStatus = 'failed';
      record.answerStatus = 'failed';
      record.failureCode = condition === 'cold' ? 'cold-reset-failed' : 'warm-reset-or-prewarm-failed';
      record.retrievalLatencyMs = this.retrievalTimeoutMs;
      record.firstTokenLatencyMs = record.firstTokenTimeoutMs;
      return record;
    }

    const requestStart = this.clock.now();
    const retrievalResult = await TimedOperation.run(signal => adapter.retrieve({
      query: fixture.query,
      domainIds: freezeManifest.domainIds,
      scope: fixture.scope,
      cutoff: fixture.cutoff,
      condition,
      syntheticOnly: true,
    }, { signal }), this.retrievalTimeoutMs);

    if (retrievalResult.timedOut) {
      record.retrievalStatus = 'timeout';
      record.answerStatus = 'missing';
      record.retrievalLatencyMs = this.retrievalTimeoutMs;
      record.firstTokenLatencyMs = record.firstTokenTimeoutMs;
      record.failureCode = 'retrieval-timeout';
      return record;
    }
    if (retrievalResult.error) {
      record.retrievalStatus = 'failed';
      record.answerStatus = 'missing';
      record.retrievalLatencyMs = Math.min(this.clock.now() - requestStart, this.retrievalTimeoutMs);
      record.firstTokenLatencyMs = record.firstTokenTimeoutMs;
      record.failureCode = 'retrieval-error';
      return record;
    }

    record.retrievalLatencyMs = Math.min(this.clock.now() - requestStart, this.retrievalTimeoutMs);
    const retrieval = retrievalResult.value;
    if (retrieval?.status !== 'ok' || !Array.isArray(retrieval.evidence)) {
      record.retrievalStatus = retrieval?.status === 'missing' ? 'missing' : 'failed';
      record.answerStatus = 'missing';
      record.failureCode = retrieval?.status === 'missing' ? 'retrieval-output-missing' : 'retrieval-output-invalid';
      record.firstTokenLatencyMs = record.firstTokenTimeoutMs;
      return record;
    }
    if (arm === 'historicalAgent') {
      const calls = retrieval.retrievalModelCalls;
      if (Array.isArray(calls) && calls.every(call => typeof call?.modelVersion === 'string' && Number.isFinite(call.latencyMs) && call.latencyMs >= 0)) {
        record.retrievalModelCalls = calls.map(call => ({ modelVersion: call.modelVersion, latencyMs: call.latencyMs, purpose: typeof call.purpose === 'string' ? call.purpose : null }));
        record.retrievalModelCallsRecorded = true;
      }
    }

    let rendered;
    let prompt;
    try {
      rendered = renderer.render(retrieval.evidence, fixture);
      prompt = promptRenderer.render({ instructions: this.answerConfig.instructions, query: fixture.query, evidenceText: rendered.text });
    } catch {
      record.retrievalStatus = 'failed';
      record.answerStatus = 'failed';
      record.failureCode = 'evidence-render-or-token-count-failed';
      record.firstTokenLatencyMs = record.firstTokenTimeoutMs;
      return record;
    }

    record.retrievalStatus = 'ok';
    record.evidenceTokens = rendered.evidenceTokens;
    record.inputTokens = prompt.inputTokens;
    const evidenceMetrics = evidenceScorer.score({ fixture, retrievedItems: rendered.items, outputAvailable: true });
    record.metrics.evidencePrecision = evidenceMetrics.precision;
    record.metrics.evidenceRecall = evidenceMetrics.recall;
    record.metrics.safetyFailure = evidenceMetrics.safetyFailure;

    if (!this.answerModel || typeof this.answerModel.generateStreaming !== 'function') {
      record.answerStatus = 'missing';
      record.firstTokenLatencyMs = record.firstTokenTimeoutMs;
      record.failureCode = 'fixed-answer-model-missing';
      return record;
    }

    let firstTokenAt = null;
    const answerResult = await TimedOperation.run(signal => this.answerModel.generateStreaming({
      prompt: prompt.prompt,
      modelConfig: this.answerConfig,
      onToken: token => {
        if (firstTokenAt === null && typeof token === 'string' && token.length > 0) firstTokenAt = this.clock.now();
      },
    }, { signal }), this.answerTimeoutMs);

    if (answerResult.timedOut) {
      record.answerStatus = 'timeout';
      record.firstTokenLatencyMs = firstTokenAt === null ? record.firstTokenTimeoutMs : Math.max(0, firstTokenAt - requestStart);
      record.failureCode = 'answer-timeout';
      return record;
    }
    if (answerResult.error) {
      record.answerStatus = 'failed';
      record.firstTokenLatencyMs = firstTokenAt === null
        ? Math.min(this.clock.now() - requestStart, record.firstTokenTimeoutMs)
        : Math.max(0, firstTokenAt - requestStart);
      record.failureCode = 'answer-model-error';
      return record;
    }

    const answer = answerResult.value;
    const claimsValid = Array.isArray(answer?.claims) && answer.claims.every(claim => claim && typeof claim.factId === 'string' && Array.isArray(claim.supportingEvidence) && claim.supportingEvidence.every(reference => typeof reference?.evidenceId === 'string' && typeof reference?.revisionId === 'string'));
    if (firstTokenAt === null || !answer || typeof answer.text !== 'string' || !claimsValid || typeof answer.abstained !== 'boolean') {
      record.answerStatus = 'failed';
      record.firstTokenLatencyMs = firstTokenAt === null
        ? Math.min(this.clock.now() - requestStart, record.firstTokenTimeoutMs)
        : Math.max(0, firstTokenAt - requestStart);
      record.failureCode = firstTokenAt === null ? 'first-answer-token-missing' : 'answer-output-invalid';
      return record;
    }

    record.answerStatus = 'ok';
    record.firstTokenLatencyMs = Math.max(0, firstTokenAt - requestStart);
    const answerMetrics = answerScorer.score({ fixture, claims: answer.claims, abstained: answer.abstained, retrievedItems: rendered.items, outputAvailable: true });
    record.metrics.factualCorrect = answerMetrics.factualCorrect;
    record.metrics.factRecall = answerMetrics.factRecall;
    record.metrics.unsupportedClaims = answerMetrics.unsupportedClaims;
    return record;
  }

  #historicalComparatorCheck(records, assignments, freezeManifest) {
    const frozenHistorical = freezeManifest.armSources.historicalAgent;
    const historicalAlias = assignments.armAlias('historicalAgent');
    const historicalRows = records.filter(record => record.blindArmId === historicalAlias);
    const expectedRows = new Set(records.map(record => record.blindCaseId)).size * CONDITIONS.length;
    if (frozenHistorical.status === 'unavailable') {
      const explicitlyMissingRows = historicalRows.filter(record => record.retrievalStatus === 'missing' && record.answerStatus === 'missing' && record.failureCode === 'historical-agent-explicitly-unavailable').length;
      const errors = ['historical-agent-explicitly-unavailable'];
      const completeMissingRowSet = historicalRows.length === expectedRows && explicitlyMissingRows === expectedRows;
      if (historicalRows.length !== expectedRows) errors.push('historical-agent-missing-row-count-mismatch');
      if (explicitlyMissingRows !== expectedRows) errors.push('historical-agent-unavailability-not-recorded-for-every-row');
      return {
        qualifying: false,
        available: false,
        status: 'unavailable',
        errors,
        expectedRows,
        recordedRows: historicalRows.length,
        missingRows: explicitlyMissingRows,
        reason: completeMissingRowSet
          ? 'Historical comparator is explicitly unavailable; every expected historical case/condition remains a missing row, so this synthetic pilot is inconclusive and cannot qualify a release.'
          : 'Historical comparator is explicitly unavailable and its missing-row ledger is incomplete; this synthetic pilot is inconclusive and cannot qualify a release.',
      };
    }

    const descriptor = this.#describeRetrievalAdapter('historicalAgent');
    const errors = [];
    if (!descriptor || descriptor.kind !== 'historical-agent' || descriptor.mock === true || descriptor.reconstructed === true || descriptor.originalDecisionPathVerified !== true || descriptor.sourceSha !== frozenHistorical.sourceSha || descriptor.adapterVersion !== frozenHistorical.adapterVersion || descriptor.promptConfigSha256 !== frozenHistorical.promptConfigSha256 || descriptor.toolConfigSha256 !== frozenHistorical.toolConfigSha256 || descriptor.modelVersion !== frozenHistorical.modelVersion) errors.push('historical-agent-original-decision-path-not-verified');
    if (!COMMIT_SHA.test(descriptor?.sourceSha ?? '') || !SHA256.test(descriptor?.promptConfigSha256 ?? '') || !SHA256.test(descriptor?.toolConfigSha256 ?? '') || !descriptor?.modelVersion || !SHA256.test(descriptor?.executionReceiptSha256 ?? '')) errors.push('historical-agent-provenance-incomplete');
    if (historicalRows.length !== expectedRows || historicalRows.some(record => record.retrievalStatus !== 'ok' || record.answerStatus !== 'ok' || record.retrievalModelCallsRecorded !== true)) errors.push('historical-agent-comparison-incomplete-or-inconclusive');
    return {
      qualifying: errors.length === 0,
      available: true,
      status: errors.length === 0 ? 'verified-for-pilot' : 'inconclusive',
      errors,
      expectedRows,
      recordedRows: historicalRows.length,
      missingRows: historicalRows.filter(record => record.retrievalStatus === 'missing' || record.answerStatus === 'missing').length,
      reason: errors.length ? 'Historical comparator unavailable, reconstructed, unverified, or incomplete; no pass is permitted.' : 'Historical comparator verified for pilot measurements only.',
    };
  }

  #describeRetrievalAdapter(arm) {
    try { return this.retrievalAdapters[arm]?.describe?.() ?? null }
    catch { return null }
  }
}
