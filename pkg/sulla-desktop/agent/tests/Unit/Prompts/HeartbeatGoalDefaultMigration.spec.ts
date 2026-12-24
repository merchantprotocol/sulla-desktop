// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const query = vi.hoisted(() => vi.fn<(sql: unknown, params?: unknown[]) => Promise<unknown[]>>(async() => []));
vi.mock('../../../database/PostgresClient', () => ({ postgresClient: { query } }));

import { SystemPromptSectionModel } from '../../../database/models/SystemPromptSectionModel';
import { HEARTBEAT_GOAL_DEFAULT_CONTENT } from '../../../prompts/sections/heartbeatGoal';

const retired = `## Heartbeat Goal — North Star

Your Human has not written a north-star goal for this install yet. Derive the right one: infer it from your Human's verified goals, commitments, and active Projects portfolio; state it in one sentence with a measurable success metric; and record it in Projects as the parent of your active goals. Your Human can replace this section with their own north star at any time, and theirs always wins.`;
const row = (content: string) => ({ id: 'heartbeat_goal', title: 'Heartbeat Goal', content, priority: 111, enabled: true,
  cache_stability: 'stable', is_builtin: true, is_generated: false, is_customized: true, source: 'baked-default', created_at: '', updated_at: null });

describe('Heartbeat goal baked-default migration', () => {
  beforeEach(() => { query.mockClear(); vi.restoreAllMocks(); });

  // Story: Heartbeat derives its north star from Memory goals and human/projects memory, and a retired shipped Projects default is repaired without replacing a human customization.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md B6 / Defect 3
  // Catches: new or upgraded installs directing agent bookkeeping into Projects or overwriting Jonathon's own north star.
  it('replaces the retired shipped default but preserves a customized goal', async() => {
    const get = vi.spyOn(SystemPromptSectionModel, 'getById');
    get.mockImplementation(async(id: string) => id === 'heartbeat_goal' ? row(retired) : null);
    await SystemPromptSectionModel.seedDefaults();
    const migration = query.mock.calls.find(([sql, params]) => String(sql).includes('UPDATE') && params?.[0] === 'heartbeat_goal');
    expect(migration?.[1]?.[1]).toBe(HEARTBEAT_GOAL_DEFAULT_CONTENT);
    expect(HEARTBEAT_GOAL_DEFAULT_CONTENT).toContain('Memory/sulla/goals.md');
    expect(HEARTBEAT_GOAL_DEFAULT_CONTENT).toContain('human and projects');
    expect(HEARTBEAT_GOAL_DEFAULT_CONTENT).not.toContain('Projects/heartbeat-idea-lab');

    query.mockClear();
    get.mockImplementation(async(id: string) => id === 'heartbeat_goal' ? row('My measurable custom north star.') : null);
    await SystemPromptSectionModel.seedDefaults();
    expect(query.mock.calls.some(([sql, params]) => String(sql).includes('UPDATE') && params?.[0] === 'heartbeat_goal')).toBe(false);
  });
});
