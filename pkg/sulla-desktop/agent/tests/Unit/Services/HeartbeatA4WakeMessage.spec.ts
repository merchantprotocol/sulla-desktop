// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { graphExecute } = vi.hoisted(() => ({ graphExecute: vi.fn(async(_state: any) => undefined) }));
vi.mock('../../../database/models/HeartbeatRunAuditModel', () => ({ HeartbeatRunAuditModel: { record: vi.fn(async() => undefined) } }));
vi.mock('../../../../main/SleepPreventionService', () => ({ startCaffeinate: vi.fn(), stopCaffeinate: vi.fn(), scheduleWake: vi.fn() }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(async(_key: string, fallback: unknown) => fallback), set: vi.fn() } }));
vi.mock('../../../services/GraphRegistry', () => ({ GraphRegistry: { getOrCreateOverlordGraph: vi.fn(async() => ({ graph: { execute: graphExecute }, state: { metadata: {}, messages: [] } })) } }));
vi.mock('../../../tools/util/CommandRunner', () => ({ runCommand: vi.fn(async() => ({ stdout: '', stderr: '', exitCode: 1 })) }));

import { RetireHeartbeatPromptSettingMigration } from '../../../database/migrations/0211_retire_heartbeat_prompt_setting';
import { HeartbeatService } from '../../../services/HeartbeatService';
import { HeartbeatRunLease, type HeartbeatLeaseWork, type HeartbeatRunLeaseOwner, type HeartbeatRunLeaseStore } from '../../../services/HeartbeatRunLease';

class MemoryLeaseStore implements HeartbeatRunLeaseStore {
  lease: HeartbeatRunLeaseOwner | null = null;
  work: HeartbeatLeaseWork = { count: 0, reasons: [], workflowRecoveries: [] };
  private add(w: HeartbeatLeaseWork) { this.work = { count: this.work.count + w.count, reasons: [...this.work.reasons, ...w.reasons], workflowRecoveries: [...this.work.workflowRecoveries, ...w.workflowRecoveries] }; }
  async claim(owner: HeartbeatRunLeaseOwner, reason: string, w: HeartbeatLeaseWork) { if (!this.lease) { this.add(w); this.lease = owner; return true; } this.add(w.count ? w : { count: 1, reasons: [reason], workflowRecoveries: [] }); return false; }
  async queueWake(reason: string) { if (!this.lease) return false; this.add({ count: 1, reasons: [reason], workflowRecoveries: [] }); return true; }
  async defer(w: HeartbeatLeaseWork) { this.add(w); }
  async pending() { return { ...this.work }; }
  async begin(owner: HeartbeatRunLeaseOwner) { if (this.lease?.token !== owner.token) return null; const w = this.work; this.work = { count: 0, reasons: [], workflowRecoveries: [] }; return w; }
  async renew(owner: HeartbeatRunLeaseOwner) { return this.lease?.token === owner.token; }
  async complete(owner: HeartbeatRunLeaseOwner) { if (this.lease?.token !== owner.token) return null; this.lease = null; return { pending: { ...this.work } }; }
  async release(owner: HeartbeatRunLeaseOwner) { if (this.lease?.token !== owner.token) return null; this.lease = null; return { ...this.work }; }
}

describe('Heartbeat wake first message', () => {
  beforeEach(() => graphExecute.mockClear());

  // Story: A Heartbeat wake starts from a short neutral trigger, not the old idea-lab brainstorm instruction.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md, live acceptance round 3
  // Catches: the legacy "brainstorm at least five fresh ideas" directive reaching the agent as its first user message.
  it('sends a neutral trigger as the first user message', async() => {
    const deps = [{ buildEnv: () => ({}) }, { read: vi.fn(async() => ({ providerId: null, weeklyWindow: null, fiveHourWindow: null, dataState: 'missing', budgetPace: null })) },
      { readDecision: vi.fn(async() => null), readState: vi.fn(async() => ({ providerId: null })), save: vi.fn(async() => undefined) },
      { decide: vi.fn(() => ({ mode: 'normal', reason: 'fixture', intervalMinutes: 15, workSize: 1, dataState: 'missing', nextDueAt: '2026-12-23T20:15:00.000Z', decidedAt: '2026-12-23T20:00:00.000Z' })) }] as const;
    const lease = new HeartbeatRunLease(new MemoryLeaseStore(), 1, 60_000, 3_600_000, 3_600_000, 30_000);
    const service = new HeartbeatService(deps[0] as any, deps[1] as any, deps[2] as any, deps[3] as any, lease, { peekBatch: async() => [], ack: async() => undefined } as any, { render: () => '' } as any) as any;
    await service.triggerHeartbeat();
    expect(graphExecute).toHaveBeenCalledTimes(1);
    const first = graphExecute.mock.calls[0][0].messages[0];
    expect(first.role).toBe('user');
    expect(first.content).not.toMatch(/brainstorm at least five fresh ideas/i);
    expect(first.content).not.toMatch(/idea lab/i);
    expect(first.content.length).toBeLessThan(600);
  });

  // Story: The wake message is exactly the 3-line trigger (plus the human's current instructions) with the delegation cap from the pacer's work size.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md, live acceptance round 3
  // Catches: idea-lab text coming back, the human's instructions being dropped, or the delegation cap leaving the 1-4 range.
  it('builds the trigger from reason, instructions and work size', () => {
    const service = new (HeartbeatService as any)({}, {}, {}, {}, {}, {}, {}) as any;
    const lines = service.buildHeartbeatPrompt('scheduled', '', 2).split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^Heartbeat wake: /);
    expect(lines.slice(1)).toEqual(['Wake reason: scheduled', 'Delegation cap: at most 2 parallel delegations this wake.']);
    expect(service.buildHeartbeatPrompt('scheduled', '', 2)).not.toMatch(/brainstorm|invent/i);

    const withInstructions = service.buildHeartbeatPrompt('scheduled', 'Focus on billing', 1);
    expect(withInstructions).toContain('\n\nCurrent instructions from the human (existing approval boundaries still apply):\nFocus on billing');
    expect(service.buildHeartbeatPrompt('x', '', 0)).toContain('at most 1 parallel');
    expect(service.buildHeartbeatPrompt('x', '', 9)).toContain('at most 4 parallel');
  });
});

describe('Retiring the heartbeatPrompt setting', () => {
  const legacyDefault = readFileSync(resolve(__dirname, '../../Support/legacyHeartbeatPromptDefault.txt'), 'utf8');
  const run = async(stored: string | null) => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const client = { query: vi.fn(async(sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      return { rows: /DELETE FROM sulla_settings/.test(sql) && stored !== null ? [{ value: stored }] : [] };
    }) };
    await RetireHeartbeatPromptSettingMigration.up(client as any);
    return { queries, writes: queries.filter(q => /INSERT INTO sulla_settings/.test(q.sql)) };
  };

  // Story: Jonathon's own edited heartbeat prompt is not lost when the old idea-lab setting is retired; the untouched default just goes away.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md, live acceptance round 3
  // Catches: the migration silently discarding a customized prompt, or re-saving the shipped idea-lab default as the human's instructions.
  it('deletes the shipped default, keeps a customized value as instructions, ignores blank', async() => {
    const def = await run(legacyDefault);
    expect(def.queries[0].params).toEqual(['heartbeatPrompt']);
    expect(def.writes).toHaveLength(0);

    const custom = await run('  My own rules  ');
    expect(custom.writes).toHaveLength(1);
    expect(custom.writes[0].params).toEqual(['heartbeatMobileInstructions', 'My own rules']);

    expect((await run('   ')).writes).toHaveLength(0);
    expect((await run(null)).writes).toHaveLength(0);
  });
  // Story: A stored copy of the old idea-lab default is retired even when line endings or trailing spaces changed its bytes, so it never becomes the human's instructions.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md, live acceptance round 3 (#4582)
  // Catches: a CRLF or whitespace-padded copy of the shipped default being appended to heartbeatMobileInstructions.
  it.each([
    ['CRLF line endings', (v: string) => v.replace(/\n/g, '\r\n')],
    ['trailing whitespace on lines', (v: string) => v.split('\n').map(l => `${ l }  `).join('\n') + '\n\n'],
    ['the shipped idea-lab phrase inside edited text', () => 'Be nice.\nBrainstorm at least five fresh ideas every wake.'],
  ])('retires a default variant with %s without saving it as instructions', async(_name, mutate) => {
    expect((await run(mutate(legacyDefault))).writes).toHaveLength(0);
  });
});
