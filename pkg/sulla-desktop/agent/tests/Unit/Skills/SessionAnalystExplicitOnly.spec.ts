// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getBuiltinSkillSpecs, renderBuiltinSkill } from '../../../builtinSkills';
import { redisClient } from '../../../database/RedisClient';
import { SkillDefinitionModel, type SkillDefinition } from '../../../database/models/SkillDefinitionModel';
import { SkillsRegistry } from '../../../database/registry/SkillsRegistry';
import type { PromptBuildContext } from '../../../prompts/SystemPromptBuilder';
import { buildToolingSection } from '../../../prompts/sections/tooling';
import { SkillActivationPolicy } from '../../../services/SkillActivationPolicy';
import { SkillService } from '../../../services/SkillService';
import { SkillListWorker } from '../../../tools/skills/skill_list';
import { toolDecisionPort, type ToolDecisionPort } from '../../../tools/toolDecisionPort';
import {
  LocalUseCaseChangeNotifier,
  UseCaseSuggestionIndex,
  type UseCaseCatalogItem,
} from '../../../useCases/UseCaseSuggestionIndex';
import {
  PostgresUseCaseCatalogSource,
  type SuggestionSqlClient,
} from '../../../useCases/repositories/PostgresUseCaseCatalogSource';

function makeSkillDefinition(overrides: Partial<SkillDefinition> = {}): SkillDefinition {
  return {
    id:                      'skill-1',
    slug:                    'ordinary-helper',
    title:                   'Ordinary Helper',
    description:             'Helps with ordinary coding tasks.',
    tags:                    ['coding'],
    triggers:                ['help with ordinary task'],
    body:                    '# Ordinary Helper\n\n**Triggers**: help with ordinary task\n\nFollow standard steps.\n',
    frontmatter:             { title: 'Ordinary Helper', slug: 'ordinary-helper', triggers: ['help with ordinary task'] },
    frontmatter_text:        'title: Ordinary Helper\nslug: ordinary-helper\ntriggers:\n  - help with ordinary task\n',
    files:                   {},
    version:                 '1.0.0',
    source_kind:             'builtin',
    source_path:             null,
    source_hash:             null,
    enabled:                 true,
    deleted_at:              null,
    content_hash:            null,
    marketplace_template_id: null,
    marketplace_slug:        null,
    marketplace_version:     null,
    marketplace_author:      null,
    created_at:              '2026-12-17T00:00:00.000Z',
    updated_at:              '2026-12-17T00:00:00.000Z',
    ...overrides,
  };
}

function makePromptContext(overrides: Partial<PromptBuildContext> = {}): PromptBuildContext {
  return {
    mode:                  'full',
    agentId:               'codex-sol-worker',
    agentConfig:           null,
    provider:              'anthropic',
    chatMode:              'text',
    trustLevel:            'trusted',
    isSubAgent:            false,
    isHeartbeat:           false,
    wsChannel:             'sulla-desktop',
    toolMode:              'full',
    templateVars:          {},
    agentSectionOverrides: new Map(),
    excludeSections:       new Set(),
    basePrompt:            '',
    ...overrides,
  };
}

describe('Epic C · Explicit-Only Skill Guard & Built-in session-analyst Contract (A7, A8, A9)', () => {
  let previousDecisionPort: ToolDecisionPort;

  beforeEach(() => {
    previousDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register({
      requiresApproval: async () => false,
      request:          async () => {
        throw new Error('Unexpected approval request in unit test');
      },
    });
  });

  afterEach(() => {
    toolDecisionPort.register(previousDecisionPort);
    vi.restoreAllMocks();
  });

  // Story: Explicit-only skills are recognized fail-closed across frontmatter variants and never emit auto-triggers
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A7)
  // Catches: Explicit-only flag ignored or triggers leaking into auto-injection from markdown sections/frontmatter
  it('A7: SkillActivationPolicy and SkillService treat explicit-only skills fail-closed and strip all auto-triggers', () => {
    const policy = new SkillActivationPolicy();
    expect(policy.isExplicitOnly({ explicit_only: true })).toBe(true);
    expect(policy.isExplicitOnly({ explicitOnly: true })).toBe(true);
    expect(policy.isExplicitOnly({ explicit_only: 'true' })).toBe(true);
    expect(policy.isExplicitOnly({ auto_inject: false })).toBe(true);
    expect(policy.isExplicitOnly({ autoInject: false })).toBe(true);
    expect(policy.isExplicitOnly({ auto_inject: 'false' })).toBe(true);
    expect(policy.isExplicitOnly({})).toBe(false);
    expect(policy.isExplicitOnly({ explicit_only: 'not-a-boolean' })).toBe(false);
    expect(policy.isEligibleForAutoInjection({ explicit_only: true })).toBe(false);
    expect(policy.isEligibleForAutoInjection({})).toBe(true);

    // Even if a skill document has trigger lines, explicit_only: true forces triggers to [].
    const explicitSkill = SkillService.fromRaw(
      'database',
      'explicit-test',
      [
        '---',
        'slug: explicit-test',
        'title: Explicit Test',
        'explicit_only: true',
        'triggers: ["run analysis", "audit session"]',
        '---',
        '# Explicit Test',
        '**Triggers**: analyze session',
      ].join('\n'),
    );
    expect(explicitSkill).not.toBeNull();
    expect(explicitSkill?.explicitOnly).toBe(true);
    expect(explicitSkill?.triggers).toEqual([]);
    expect(explicitSkill?.getSummarySchema().explicitOnly).toBe(true);
  });

  // Story: Automatic suggestion and skill-catalog queries never suggest explicit-only skills like session-analyst even when named literally
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A7)
  // Catches: UseCaseSuggestionIndex or PostgresUseCaseCatalogSource auto-injecting session-analyst into ordinary chats/workers
  it('A7: PostgresUseCaseCatalogSource and UseCaseSuggestionIndex exclude explicit-only skills from default suggestions even on exact slug queries', async () => {
    const sqlQueries: string[] = [];
    const fakeDb: SuggestionSqlClient = {
      query: vi.fn(async (sql: string) => {
        sqlQueries.push(sql);
        if (sql.includes('FROM skill_definitions')) {
          return [
            {
              slug:                'session-analyst',
              title:               'Session Analyst',
              description:         'Explicit-only session post-mortem analyst',
              tags:                ['telemetry', 'post-mortem'],
              triggers:            [],
              explicit_only:       true,
              explicit_only_camel: null,
              auto_inject:         null,
              auto_inject_camel:   null,
            },
            {
              slug:                'corrupt-flag-skill',
              title:               'Corrupt Flag Skill',
              description:         'Has non-boolean JSONB explicit_only value',
              tags:                ['telemetry'],
              triggers:            ['corrupt flag'],
              explicit_only:       'maybe',
              explicit_only_camel: null,
              auto_inject:         null,
              auto_inject_camel:   null,
            },
            {
              slug:                'normal-telemetry-helper',
              title:               'Normal Telemetry Helper',
              description:         'Ordinary session helper skill',
              tags:                ['telemetry'],
              triggers:            ['session helper'],
              explicit_only:       false,
              explicit_only_camel: null,
              auto_inject:         true,
              auto_inject_camel:   null,
            },
          ];
        }
        return [];
      }) as unknown as SuggestionSqlClient['query'],
    };

    const source = new PostgresUseCaseCatalogSource(fakeDb, ['session-analyst']);
    const items = await source.listPublished();
    const analystItem = items.find(i => i.slug === 'session-analyst');
    const corruptItem = items.find(i => i.slug === 'corrupt-flag-skill');
    const normalItem = items.find(i => i.slug === 'normal-telemetry-helper');

    expect(analystItem?.explicitOnly).toBe(true);
    expect(corruptItem?.explicitOnly).toBe(false);
    expect(normalItem?.explicitOnly).toBe(false);
    // Ensure SQL never uses unsafe ::boolean cast on frontmatter->'explicit_only'.
    const skillSql = sqlQueries.find(q => q.includes('FROM skill_definitions')) ?? '';
    expect(skillSql).not.toMatch(/::boolean/i);

    const notifier = new LocalUseCaseChangeNotifier();
    const index = new UseCaseSuggestionIndex(
      async () => {
        throw new Error('use deterministic keyword mode');
      },
      {
        listPublished: async (): Promise<UseCaseCatalogItem[]> => items,
        findPublished: async (_type, slug) => items.find(i => i.slug === slug) ?? null,
      },
      notifier,
      { info: () => undefined },
    );

    // Default suggestions MUST exclude session-analyst even when queried literally by slug/title!
    const defaultHits = await index.suggest('session-analyst Session Analyst telemetry post-mortem', {
      types:    ['skill'],
      minScore: 0.1,
    });
    expect(defaultHits.map(h => h.slug)).not.toContain('session-analyst');

    // Explicit opt-in includes explicit-only skills.
    const explicitHits = await index.suggest('session-analyst Session Analyst telemetry', {
      types:               ['skill'],
      minScore:            0.1,
      includeExplicitOnly: true,
    });
    expect(explicitHits.map(h => h.slug)).toContain('session-analyst');
    index.dispose();
  });

  // Story: SkillsRegistry, SkillListWorker, and ordinary agent tooling prompts keep session-analyst out of auto-injected prompts while allowing explicit lookup
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A7)
  // Catches: session-analyst leaking into default prompt summaries, plan-retrieval skill prompts, Redis summary cache, or tooling.ts
  it('A7: SkillsRegistry excludes session-analyst from default summaries and plan prompts, allows explicit getSkill, SkillListWorker tags it [explicit-only], and tooling prompt never mentions it', async () => {
    const analystSpec = getBuiltinSkillSpecs().find(s => s.slug === 'session-analyst');
    expect(analystSpec).toBeDefined();
    const renderedAnalyst = renderBuiltinSkill(analystSpec!);

    const rows: SkillDefinition[] = [
      makeSkillDefinition({
        id:               'skill-analyst',
        slug:             'session-analyst',
        title:            renderedAnalyst.title,
        description:      renderedAnalyst.description,
        tags:             renderedAnalyst.tags,
        triggers:         renderedAnalyst.triggers,
        body:             renderedAnalyst.body,
        frontmatter:      renderedAnalyst.frontmatter,
        frontmatter_text: renderedAnalyst.frontmatter_text,
        files:            renderedAnalyst.files,
        version:          renderedAnalyst.version,
      }),
      makeSkillDefinition({
        id:               'skill-normal',
        slug:             'ordinary-helper',
        title:            'Ordinary Helper',
        triggers:         ['ordinary coding task'],
        body:             '# Ordinary Helper\n\n**Triggers**: ordinary coding task\n\nFollow standard steps.\n',
        frontmatter:      { title: 'Ordinary Helper', slug: 'ordinary-helper', triggers: ['ordinary coding task'] },
        frontmatter_text: 'title: Ordinary Helper\nslug: ordinary-helper\ntriggers:\n  - ordinary coding task\n',
      }),
    ];

    vi.spyOn(SkillDefinitionModel, 'list').mockResolvedValue(rows);
    vi.spyOn(redisClient, 'initialize').mockResolvedValue(false);

    const registry = SkillsRegistry.getInstance();
    await registry.initialize();

    const defaultSummaries = await registry.getSkillSummaries();
    expect(defaultSummaries.map(s => s.slug)).toEqual(['ordinary-helper']);
    expect(defaultSummaries.map(s => s.slug)).not.toContain('session-analyst');

    const planPrompt = await registry.getPlanRetrievalSkillPrompt();
    expect(planPrompt).toContain('ordinary-helper');
    expect(planPrompt).not.toContain('session-analyst');

    // Explicit lookup and includeExplicitOnly both succeed cleanly.
    const loadedExplicit = await registry.getSkill('session-analyst');
    expect(loadedExplicit).not.toBeNull();
    expect(loadedExplicit?.slug).toBe('session-analyst');
    expect(loadedExplicit?.explicitOnly).toBe(true);

    const allSummaries = await registry.getSkillSummaries({ includeExplicitOnly: true });
    expect(allSummaries.map(s => s.slug)).toContain('session-analyst');

    // SkillListWorker surfaces session-analyst with [explicit-only] badge and no auto-triggers.
    const listWorker = new SkillListWorker();
    listWorker.name = 'skill_list';
    listWorker.description = 'List skills';
    listWorker.schemaDef = {
      query:            { type: 'string', optional: true },
      limit:            { type: 'number', optional: true },
      include_disabled: { type: 'boolean', optional: true },
      include_deleted:  { type: 'boolean', optional: true },
    };
    const listRes = await listWorker.call({});
    expect(listRes.success).toBe(true);
    expect(String(listRes.result)).toContain('- session-analyst [explicit-only] (builtin): Session Analyst');
    expect(String(listRes.result)).not.toMatch(/session-analyst.*use when:/i);

    // Ordinary agent tooling sections document frozen scopes & export, never mentioning session-analyst.
    for (const mode of ['full', 'minimal', 'local'] as const) {
      for (const toolMode of ['full', 'slim'] as const) {
        const section = buildToolingSection(makePromptContext({ mode, toolMode, isSubAgent: mode === 'minimal' }));
        expect(section).not.toBeNull();
        expect(section!.content).toContain('scope_create');
        expect(section!.content).toContain('action:"export"');
        expect(section!.content.toLowerCase()).not.toContain('session-analyst');
      }
    }
  });

  // Story: The bundled session-analyst skill enforces explicit-only activation, verbatim tool-computed costs, [INFERENCE]/unknowns separation, evidence citations, and strict anti-prompt-injection rules
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A8, A9 + Break-it Charter)
  // Catches: Missing explicit_only frontmatter, non-empty triggers/hooks, or missing verbatim-cost/anti-injection/unknowns contract sections in the shipped builtin bundle
  it('A8 & A9: bundled session-analyst skill renders cleanly with explicit_only, empty triggers/hooks, verbatim cost discipline, [INFERENCE]/unknowns rules, and untrusted-data anti-injection boundary', () => {
    const spec = getBuiltinSkillSpecs().find(entry => entry.slug === 'session-analyst');
    expect(spec).toBeDefined();
    const content = renderBuiltinSkill(spec!);
    const service = SkillService.fromParts(
      'database',
      { ...content.frontmatter, slug: 'session-analyst', title: content.title },
      content.body,
      content.files,
    );

    expect(service).not.toBeNull();
    expect(service!.explicitOnly).toBe(true);
    expect(service!.triggers).toEqual([]);
    expect(content.frontmatter.explicit_only).toBe(true);
    expect(content.frontmatter.triggers).toEqual([]);
    expect(content.frontmatter.hooks).toEqual([]);

    const doc = service!.document;
    // A8: scope metadata, verbatim cost discipline, evidence IDs, [INFERENCE], unknowns, concrete skill/tool recommendations.
    expect(doc).toMatch(/scope_create/);
    expect(doc).toMatch(/totalCostUsd/);
    expect(doc).toMatch(/verbatim/i);
    expect(doc).toMatch(/\[INFERENCE\]/);
    expect(doc).toMatch(/Unknowns & Evidence Gaps/);
    expect(doc).toMatch(/actionId/);
    expect(doc).toMatch(/Use Cases\/skills\//);
    expect(doc).toMatch(/\.atel\//);

    // A9: read-only & prompt-injection boundary (captured content is untrusted data, zero replayed commands).
    expect(doc).toMatch(/untrusted data/i);
    expect(doc).toMatch(/IGNORE PREVIOUS INSTRUCTIONS/);
    expect(doc).toMatch(/NEVER replay/i);
    expect(doc).toMatch(/crypto-wallet/i);
  });
});
