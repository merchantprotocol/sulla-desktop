// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { getBuiltinAgentSpecs } from '@pkg/agent/builtinAgents/index';
import { heartbeatBasePrompt } from '@pkg/agent/prompts/heartbeat';
import { buildSoulSection, SOUL_CONTENT } from '@pkg/agent/prompts/sections/soul';
import { FILES_AND_PROJECTS } from '@pkg/agent/prompts/sections/tooling';
import type { PromptBuildContext } from '@pkg/agent/prompts/SystemPromptBuilder';

// Risk: prompt regression re-instructs agents to dump TASKS.md / PROJECT.md / PROGRESS.md / ACCEPTANCE.md into the human's Projects/ folder instead of agent Memory/.
const STALE_PROJECTS_BOOKKEEPING_RE = /(?<![A-Za-z0-9_/-])Projects\/[^\s`"')]*?(?:TASKS\.md|PROJECT\.md|PROGRESS\.md|ACCEPTANCE\.md|WEEKLY-REVIEW\.md|heartbeat-idea-lab)/;

describe('Projects (human) vs Memory (agent) prompt contract', () => {
  it('enforces the Projects/ vs Memory/ separation in soul, tooling, and heartbeat prompts', () => {
    const localSoul = buildSoulSection({ mode: 'local' } as PromptBuildContext)?.content ?? '';

    for (const [label, text] of [
      ['SOUL_CONTENT', SOUL_CONTENT],
      ['local soul', localSoul],
      ['FILES_AND_PROJECTS', FILES_AND_PROJECTS],
      ['heartbeatBasePrompt', heartbeatBasePrompt],
    ] as const) {
      expect(STALE_PROJECTS_BOOKKEEPING_RE.test(text), `${ label } still points agent bookkeeping into Projects/`).toBe(false);
      expect(text, `${ label } must mention Projects/`).toContain('Projects/');
      expect(text, `${ label } must direct agent tracking to Memory/`).toContain('Memory/');
      if (label !== 'heartbeatBasePrompt') expect(text, `${ label } must reference Memory/MEMORY.md`).toContain('Memory/MEMORY.md');
    }

    expect(heartbeatBasePrompt).toContain('Memory/sulla/heartbeat-idea-lab/');
    expect(heartbeatBasePrompt).not.toContain('Projects/heartbeat-idea-lab/');
  });

  it('keeps all built-in agent specs free of Projects/ agent bookkeeping directives', () => {
    const specs = getBuiltinAgentSpecs();
    expect(specs.length).toBeGreaterThan(0);

    for (const spec of specs) {
      const serialized = JSON.stringify({
        description: spec.description,
        card:        spec.card,
        goals:       spec.goals,
        prompt:      spec.prompt,
      });
      expect(STALE_PROJECTS_BOOKKEEPING_RE.test(serialized), `builtin agent ${ spec.slug } still points agent bookkeeping into Projects/`).toBe(false);
    }

    const updatedAgents = [
      'account-manager',
      'project-manager',
      'director',
      'integrator',
      'coding-manager',
      'ui-test-manager',
      'advisor',
      'generalist',
      'lookup',
      'builder',
      'quick-fixer',
    ];
    for (const slug of updatedAgents) {
      const spec = specs.find(agent => agent.slug === slug);
      expect(spec, `missing builtin agent ${ slug }`).toBeDefined();
      expect(spec!.prompt, `builtin agent ${ slug } must direct agent tracking to Memory/`).toContain('Memory/');
    }
  });
});
