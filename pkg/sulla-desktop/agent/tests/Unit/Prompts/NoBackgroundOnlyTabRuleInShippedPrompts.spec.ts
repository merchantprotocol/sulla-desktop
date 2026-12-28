// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { getBuiltinAgentSpecs, renderBuiltinAgent } from '@pkg/agent/builtinAgents';
import { callingYourTeamSection } from '@pkg/agent/prompts/callingYourTeam';
import { AgentTeamRecallService } from '@pkg/agent/services/AgentTeamRecall';
import { resolveMemorySeedDir } from '@pkg/agent/utils/sullaPaths';

const FORBIDDEN = ['never open visible tabs', 'never open a visible tab', 'never use `"tab"`', 'not even for leads'];
const HOME = '/home/synthetic';
const GIT = { name: 'Synthetic User', email: 'synthetic@example.invalid' };

const offending = (text: string) => FORBIDDEN.filter(phrase => text.toLowerCase().includes(phrase));

function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

// Story: Agents are told they may ask for one foreground tab with a reason, not that visible tabs are forbidden
// Asked: 2026-12-28 · Source: Jonathon chat, epic "Agent tabs open in background, opt-in foreground"
// Catches: a shipped prompt, team header or memory-seed page that still says agents must never open a visible tab
describe('shipped agent guidance about foreground tabs', () => {
  it('built-in agent prompts carry no "never open a visible tab" rule', () => {
    const specs = getBuiltinAgentSpecs();
    expect(specs.length).toBeGreaterThan(0);
    const offenders = specs
      .map(spec => ({ slug: spec.slug, hits: offending(JSON.stringify(renderBuiltinAgent(spec, HOME, GIT))) }))
      .filter(entry => entry.hits.length);
    expect(offenders).toEqual([]);
  });

  it('the calling-your-team section and the team directory header carry no such rule', async() => {
    const service = new AgentTeamRecallService(
      { query: async() => [{ type: 'agent' as const, slug: 'worker', title: 'W', description: 'd', score: 0.5, reason: 'semantic match' }] },
      async() => ({ slug: 'lead', can_call: ['worker'], prompt_content: '', system_prompt: '', prompt_files: {} } as any),
      async slugs => slugs.map(slug => ({
        slug, name: slug, description: 'd', whenToCall: '', whenNotToCall: '', send: '', returns: '', costTier: null, canCall: [],
        frontDoor: false, provider: null, model: null, modelSlot: null, builtin: false, enabled: true, status: 'active',
      } as any)),
      card => `- ${ card.slug }`,
    );
    const context = await service.buildContext({ agentSlug: 'lead', text: 'help', depth: 1 });
    expect(context).toContain('Team directory');
    expect(offending(callingYourTeamSection)).toEqual([]);
    expect(offending(context)).toEqual([]);
  });

  it('shipped memory-seed pages and skills carry no such rule', () => {
    const files = listFiles(resolveMemorySeedDir());
    expect(files.length).toBeGreaterThan(0);
    const offenders = files
      .map(file => ({ file: path.relative(resolveMemorySeedDir(), file), hits: offending(fs.readFileSync(file, 'utf8')) }))
      .filter(entry => entry.hits.length);
    expect(offenders).toEqual([]);
  });
});
