// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { graphExecute, auditRecord, ack, notify } = vi.hoisted(() => ({
  notify:       vi.fn(async(..._args: unknown[]) => undefined),
  graphExecute: vi.fn(async(_state: any, _entry: string) => undefined),
  auditRecord:  vi.fn(async(_row: any) => undefined),
  ack:          vi.fn(async(_ids: unknown) => undefined),
}));
vi.mock('../../../database/models/HeartbeatRunAuditModel', () => ({ HeartbeatRunAuditModel: { record: auditRecord } }));
vi.mock('../../../../main/SleepPreventionService', () => ({ startCaffeinate: vi.fn(), stopCaffeinate: vi.fn(), scheduleWake: vi.fn() }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(async(_key: string, fallback: unknown) => fallback), set: vi.fn() } }));
vi.mock('../../../services/GraphRegistry', () => ({ GraphRegistry: { getOrCreateOverlordGraph: vi.fn(async() => ({ graph: { execute: graphExecute }, state: { metadata: {}, messages: [] } })) } }));
vi.mock('../../../tools/util/CommandRunner', () => ({ runCommand: vi.fn(async() => ({ stdout: '', stderr: '', exitCode: 1 })) }));
vi.mock('../../../middleware/SubconsciousMiddleware', () => ({ runSubconsciousMiddleware: vi.fn(async() => undefined) }));
vi.mock('@pkg/main/chromeApi', () => ({ getChromeApi: () => ({ notifications: { create: notify } }) }));
vi.mock('../../../tools/workflow/routines_digest', () => ({ buildRoutinesDigest: vi.fn(async() => '') }));

import { GraphRegistry } from '../../../services/GraphRegistry';
import { CliFaultError } from '../../../languagemodels/cliFaultRecovery';
import { ProviderQuotaWaitActive, ProviderRateLimitWaitActive } from '../../../languagemodels/quota/ProviderQuotaWaitActive';
import { InfrastructureFailure } from '../../../languagemodels/providerRecovery';
import { HeartbeatNode } from '../../../nodes/HeartbeatNode';
import { HeartbeatRunLease, type HeartbeatLeaseWork, type HeartbeatRunLeaseOwner, type HeartbeatRunLeaseStore } from '../../../services/HeartbeatRunLease';
import { HeartbeatService } from '../../../services/HeartbeatService';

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

function wakeService(): HeartbeatService {
  const deps = [{ buildEnv: () => ({}) }, { read: vi.fn(async() => ({ providerId: null, weeklyWindow: null, fiveHourWindow: null, dataState: 'missing', budgetPace: null })) },
    { readDecision: vi.fn(async() => null), readState: vi.fn(async() => ({ providerId: null })), save: vi.fn(async() => undefined) },
    { decide: vi.fn(() => ({ mode: 'normal', reason: 'fixture', intervalMinutes: 15, workSize: 1, dataState: 'missing', nextDueAt: '2026-12-23T20:15:00.000Z', decidedAt: '2026-12-23T20:00:00.000Z' })) }] as const;
  const lease = new HeartbeatRunLease(new MemoryLeaseStore(), 1, 60_000, 3_600_000, 3_600_000, 30_000);
  const inbox = { peekBatch: async() => [{ id: 'entry-1' }], ack } as any;
  return new HeartbeatService(deps[0] as any, deps[1] as any, deps[2] as any, deps[3] as any, lease, inbox, { render: () => '' } as any);
}

function nodeWithReply(chat: () => Promise<any>): HeartbeatNode {
  const node = new HeartbeatNode() as any;
  vi.spyOn(node, 'enrichPrompt').mockResolvedValue('system');
  vi.spyOn(node, 'shouldInjectObservationsForAgent').mockResolvedValue(false);
  vi.spyOn(node, 'injectTurnContext').mockResolvedValue(undefined);
  vi.spyOn(node, 'injectSubconsciousAssistantContext').mockReturnValue(undefined);
  vi.spyOn(node, 'updateAgentStatusNote').mockResolvedValue(undefined);
  vi.spyOn(node, 'processPendingToolCalls').mockResolvedValue(undefined);
  vi.spyOn(node, 'normalizedChat').mockImplementation(chat);
  return node;
}

const freshState = () => ({ metadata: { consecutiveSameNode: 0 }, messages: [{ role: 'user', content: 'wake' }] }) as any;

describe('Heartbeat A4: a wake whose model cannot start is a failed wake', () => {
  beforeEach(() => { graphExecute.mockReset(); auditRecord.mockClear(); ack.mockClear(); notify.mockClear(); });

  // Story: When the heartbeat's model CLI fails to spawn, the audit says failed with the reason, instead of done.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C1, live acceptance round 3
  // Catches: a spawn failure recorded as completed/done, the inbox acked, and the failure counter reset.
  it.each([
    ['InfrastructureFailure', () => new InfrastructureFailure('synthetic runtime setup failed')],
    ['CliFaultError spawn', () => new CliFaultError('spawn', 'synthetic cli spawn ENOENT')],
  ])('records %s as failed, counts it, and keeps the inbox', async(_name, makeError) => {
    const error = makeError();
    graphExecute.mockRejectedValue(error);
    const service = wakeService();
    await (service as any).triggerHeartbeat();
    const rows = auditRecord.mock.calls.map(c => c[0]);
    const last = rows[rows.length - 1];
    expect(last.status).toBe('failed');
    expect(last.error).toContain(error.message);
    expect(rows.some(r => r.status === 'done' || r.status === 'completed')).toBe(false);
    expect(service.getStatus().consecutiveFailures).toBe(1);
    expect(ack).not.toHaveBeenCalled();
  });

  // Story: A wake that really finishes with <AGENT_DONE> still records done and acks its inbox.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C1, live acceptance round 3
  // Catches: the failed-wake fix turning every wake into a failure.
  it('records a successful wake as done', async() => {
    graphExecute.mockImplementation(async(state: any) => { state.metadata.agent = { status: 'done' }; });
    const service = wakeService();
    await (service as any).triggerHeartbeat();
    const rows = auditRecord.mock.calls.map(c => c[0]);
    expect(rows[rows.length - 1].status).toBe('done');
    expect(service.getStatus().consecutiveFailures).toBe(0);
    expect(ack).toHaveBeenCalled();
  });

  // Story: A model that cannot start makes the heartbeat node fail, so the graph and service can record the failure.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C1, live acceptance round 3
  // Catches: the node swallowing the provider error and reporting an empty "in_progress" reply that the graph treats as done.
  it('rejects from the node when the provider rejects', async() => {
    const node = nodeWithReply(async() => { throw new CliFaultError('spawn', 'synthetic cli spawn ENOENT'); });
    const state = freshState();
    await expect(node.execute(state)).rejects.toThrow(/spawn ENOENT/);
    expect(state.metadata.agent?.status).not.toBe('in_progress');
  });

  // Story: A wake whose model answers with <AGENT_DONE> is recorded done by the node.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C1, live acceptance round 3
  // Catches: the node no longer reporting done for a successful reply.
  it('records done on the node for a successful AGENT_DONE reply', async() => {
    const node = nodeWithReply(async() => ({ content: '<AGENT_DONE>All quiet.</AGENT_DONE>' }));
    const state = freshState();
    await node.execute(state);
    expect(state.metadata.agent.status).toBe('done');
  });

  // Story: When neither the picked agent nor the shipped heartbeat agent can run, the wake is recorded failed with the reason, never skipped or done.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A3, live acceptance round 3 (#4573)
  // Catches: an unrunnable wake being written to the audit as skipped/done and the failure never counted.
  it('records a wake with no runnable agent as failed with the reason', async() => {
    const failureReason = 'heartbeat_agent_unavailable: picked_agent_deleted:gone; picked_agent_deleted:heartbeat';
    vi.mocked(GraphRegistry.getOrCreateOverlordGraph).mockResolvedValueOnce({ graph: { execute: graphExecute }, state: { metadata: { heartbeatRun: { failureReason } }, messages: [] } } as any);
    const service = wakeService();
    await (service as any).triggerHeartbeat();
    const rows = auditRecord.mock.calls.map(c => c[0]);
    const last = rows[rows.length - 1];
    expect(last.status).toBe('failed');
    expect(last.error).toContain(failureReason);
    expect(rows.some(r => r.status === 'skipped' || r.status === 'done')).toBe(false);
    expect(graphExecute).not.toHaveBeenCalled();
    expect(service.getStatus().consecutiveFailures).toBe(1);
  });
  // Story: A heartbeat that keeps failing is recorded in the audit, and never raises an OS "operator is down" popup.
  // Asked: 2026-12-23 · Source: Jonathon's rule: failures go to heartbeat_run_audit, no popups (live acceptance round 3, #4582)
  // Catches: the failure-streak notification coming back after three failed wakes.
  it('records repeated failures without any notification', async() => {
    graphExecute.mockRejectedValue(new CliFaultError('spawn', 'synthetic cli spawn ENOENT'));
    const service = wakeService();
    for (let i = 0; i < 4; i++) await (service as any).triggerHeartbeat();
    expect(service.getStatus().consecutiveFailures).toBe(4);
    expect(auditRecord.mock.calls.filter(c => c[0].status === 'failed')).toHaveLength(4);
    expect(notify).not.toHaveBeenCalled();
  });

  // Story: When the provider's quota or rate-limit wait refuses the run, the wake is a planned skip with the provider named, not a failure.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5, live acceptance round 3 (#4582)
  // Catches: a quota wait being recorded failed and counted toward the failure streak.
  it.each([
    ['quota refusal', () => new ProviderQuotaWaitActive('codex', undefined, Date.now() + 3_600_000, 'synthetic quota wait')],
    ['rate-limit refusal', () => new ProviderRateLimitWaitActive('codex', undefined, Date.now() + 60_000, 'synthetic rate limit')],
    ['refusal as a cause', () => Object.assign(new Error('graph step failed'), { cause: new ProviderQuotaWaitActive('codex', undefined, Date.now() + 3_600_000, 'synthetic quota wait') })],
  ])('records a %s as skipped with picked_model_quota_blocked and no failure', async(_name, makeError) => {
    graphExecute.mockRejectedValue(makeError());
    const service = wakeService();
    await (service as any).triggerHeartbeat();
    const rows = auditRecord.mock.calls.map(c => c[0]);
    const last = rows[rows.length - 1];
    expect(last.status).toBe('skipped');
    expect(last.statusNote).toContain('picked_model_quota_blocked:codex');
    expect(rows.some(r => r.status === 'failed')).toBe(false);
    expect(service.getStatus().consecutiveFailures).toBe(0);
  });
});
