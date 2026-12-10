// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { AgentActionController } from '@pkg/services/agentState/AgentActionController';
import { AgentStateClient, type AgentStateTransport, type AgentStateWindow } from '@pkg/services/agentState/AgentStateClient';
import { AgentTreeBuilder } from '@pkg/services/agentState/AgentTreeBuilder';
import { AgentStateRowPresenter } from '@pkg/services/agentState/AgentStateRowPresenter';
import { ThreadAgentActivityPresenter } from '@pkg/services/agentState/ThreadAgentActivityPresenter';
import { StopAttributionFormatter } from '@pkg/agent/app/Formatters/StopAttributionFormatter';
import type { AgentActionResult, AgentStateRow, AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';

class FakeTransport implements AgentStateTransport {
  snapshot:         AgentStateSnapshot;
  result:           AgentActionResult = { ok: true };
  snapshotReader?:  () => Promise<AgentStateSnapshot>;
  private readonly listeners = new Map<string, (event: unknown, snapshot: AgentStateSnapshot) => void>();
  constructor(snapshot: AgentStateSnapshot) { this.snapshot = snapshot }
  invoke(channel: string): Promise<unknown> { return channel === 'agents:state-snapshot'
    ? this.snapshotReader?.() ?? Promise.resolve(this.snapshot)
    : Promise.resolve(this.result) }
  on(channel: string, listener: (event: unknown, snapshot: AgentStateSnapshot) => void): unknown { this.listeners.set(channel, listener); return undefined }
  removeListener(channel: string): unknown { this.listeners.delete(channel); return undefined }
  push(snapshot: AgentStateSnapshot): void { this.listeners.get('agents:state-changed')?.({}, snapshot) }
  emit(channel: string): void { this.listeners.get(channel)?.({}, this.snapshot) }
}
class FakeHost implements AgentStateWindow {
  intervalMs = 0;
  intervalHandler?: () => void;
  private readonly listeners = new Map<string, () => void>();
  private readonly documentListeners = new Map<string, () => void>();
  document = {
    visibilityState: 'visible',
    addEventListener: (type: string, listener: () => void) => this.documentListeners.set(type, listener),
    removeEventListener: (type: string) => this.documentListeners.delete(type),
  };
  addEventListener(type: string, listener: () => void): void { this.listeners.set(type, listener) }
  removeEventListener(type: string): void { this.listeners.delete(type) }
  setInterval(handler: () => void, ms: number): ReturnType<typeof setInterval> { this.intervalHandler = handler; this.intervalMs = ms; return 1 as unknown as ReturnType<typeof setInterval> }
  clearInterval(_handle: ReturnType<typeof setInterval>): void {}
  trigger(type: string): void { this.listeners.get(type)?.() }
  triggerDocument(type: string): void { this.documentListeners.get(type)?.() }
}
class RowFactory {
  create(key: string, rootThreadId = 'root', parentKey: string | null = null): AgentStateRow {
    const [jobId, task = '0'] = key.split(':'); const [parentJobId, parentTask = ''] = parentKey?.split(':') ?? [];
    return { key, jobId, taskIndex: Number(task), parentJobId: parentJobId || null, parentTaskIndex: parentJobId ? Number(parentTask) : null, rootThreadId, threadId: `thread-${ key }`, depth: parentKey ? 1 : 0, agentId: 'codex-sol-worker', label: key, visibility: 'hidden', state: 'working', stateReason: null, killedByHuman: false, waitingOnChildren: 0, startedAt: '2026-11-04T20:00:00.000Z', endedAt: null, lastActivityAt: '2026-11-04T20:00:00.000Z', lastCheckinAt: null, lastCheckinSummary: null, canMessage: true, canStop: true, canOpen: true };
  }
}
const snapshot = (version: number, rows: AgentStateRow[]): AgentStateSnapshot => ({ version, generatedAt: '2026-11-04T20:00:00.000Z', rows });
const revisionedSnapshot = (sourceGeneration: number, sequence: number, rows: AgentStateRow[]): AgentStateSnapshot => ({
  version: sourceGeneration,
  revision: { sourceGeneration, sequence },
  generatedAt: '2026-11-04T20:00:00.000Z',
  rows,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept });
  return { promise, resolve };
}

describe('AgentTreeBuilder', () => {
  it('nests every descendant, excludes another chat, and keeps an orphan visible', () => {
    // risk: orchestrator visibility
    const factory = new RowFactory(); const manager = factory.create('manager:0'); const worker = factory.create('worker:0', 'root', manager.key); const grand = factory.create('grand:0', 'root', worker.key); grand.depth = 2; const orphan = factory.create('orphan:0', 'root', 'dropped:0'); const other = factory.create('other:0', 'other-root');
    const tree = new AgentTreeBuilder([grand, other, orphan, worker, manager]).forThread('root');
    expect(tree.map(node => node.row.key)).toEqual(['manager:0', 'orphan:0']);
    expect(tree[0].children[0].row.key).toBe('worker:0');
    expect(tree[0].children[0].children[0].row.key).toBe('grand:0');
    expect(tree[0].children[0].depth).toBe(1);
    expect(tree[0].children[0].children[0].depth).toBe(2);
    expect(new AgentTreeBuilder([grand, other, orphan, worker, manager]).flatten(tree).some(node => node.row.key === other.key)).toBe(false);
  });

  it('keeps malformed cycles visible once without recursing forever', () => {
    // risk: orchestrator visibility
    const factory = new RowFactory();
    const first = factory.create('first:0', 'root', 'second:0');
    const second = factory.create('second:0', 'root', 'first:0');
    const builder = new AgentTreeBuilder([first, second]);
    const flattened = builder.flatten(builder.forThread('root'));
    expect(flattened.map(node => node.row.key).sort()).toEqual(['first:0', 'second:0']);
  });
});

describe('AgentStateClient', () => {
  // Story: Jonathon can wake the machine without replaying slept-through activity, while later live activity remains visible
  // Asked: 2026-12-10 · Source: wake-load epic PO request, story 2
  // Catches: duplicate wake resyncs or a resumed snapshot being published without a history baseline
  it('coalesces wake resyncs and publishes a baseline before the resumed snapshot', async() => {
    const factory = new RowFactory();
    const beforeWake = snapshot(1, [factory.create('before-wake:0')]);
    const afterWake = snapshot(2, [factory.create('during-sleep:0')]);
    const transport = new FakeTransport(beforeWake);
    const pending = deferred<AgentStateSnapshot>();
    let reads = 0;
    transport.snapshotReader = () => { reads += 1; return reads === 1 ? Promise.resolve(beforeWake) : pending.promise; };
    const client = new AgentStateClient(transport, new FakeHost());
    await client.start();

    transport.emit('system-resumed');
    transport.emit('system-resumed');
    await Promise.resolve();

    expect(reads).toBe(2);
    expect(client.baseline.value?.snapshot).toEqual(beforeWake);
    pending.resolve(afterWake);
    await Promise.resolve();
    await Promise.resolve();
    expect(client.snapshot.value).toEqual(afterWake);
    expect(client.baseline.value?.snapshot).toEqual(afterWake);
    client.stop();
  });

  // Story: Jonathon sees one wake baseline even when a renderer detects sleep before the main-process resume event
  // Asked: 2026-12-10 · Source: wake-load epic S6 review brief, F1
  // Catches: a completed local wake resync followed by system-resumed creating a second baseline
  it('does not create a second baseline when system-resumed follows a completed timer-gap resync', async() => {
    const factory = new RowFactory();
    const beforeWake = snapshot(1, [factory.create('before-gap:0')]);
    const afterWake = snapshot(2, [factory.create('during-gap:0')]);
    const transport = new FakeTransport(beforeWake);
    let reads = 0;
    transport.snapshotReader = async() => ++reads === 1 ? beforeWake : afterWake;
    const host = new FakeHost();
    let now = 1_000;
    const client = new AgentStateClient(transport, host, 60_000, { now: () => now }, 75_000);
    await client.start();

    now += 135_001;
    host.intervalHandler?.();
    await Promise.resolve();
    await Promise.resolve();
    const localWakeSequence = client.baseline.value?.sequence;
    expect(client.baseline.value?.snapshot).toEqual(afterWake);

    transport.emit('system-resumed');
    await Promise.resolve();
    await Promise.resolve();
    expect(client.baseline.value?.sequence).toBe(localWakeSequence);
    client.stop();
  });

  it('backs off snapshot polling to 60 seconds and skips timer reads while hidden', async() => {
    // risk: idle or background views amplify agent-job database polling
    const transport = new FakeTransport(snapshot(1, []));
    let reads = 0;
    const invoke = transport.invoke.bind(transport);
    transport.invoke = async(channel: string) => { reads++; return invoke(channel) };
    const host = new FakeHost();
    const client = new AgentStateClient(transport, host);
    await client.start();
    expect(host.intervalMs).toBe(60_000);
    host.document.visibilityState = 'hidden';
    host.intervalHandler?.();
    expect(reads).toBe(1);
    host.document.visibilityState = 'visible';
    host.intervalHandler?.();
    expect(reads).toBe(2);
    client.stop();
  });

  it('applies pushes, ignores older revisions, and resync restores authoritative rows after a drop', async() => {
    // risk: stale operational state
    const factory = new RowFactory(); const transport = new FakeTransport(snapshot(1, [factory.create('first:0')])); const client = new AgentStateClient(transport, new FakeHost());
    await client.start(); transport.push(snapshot(3, [factory.create('pushed:0')])); transport.push(snapshot(3, [factory.create('equal:0')])); transport.push(snapshot(2, [factory.create('old:0')]));
    expect(client.snapshot.value.rows.map(row => row.key)).toEqual(['pushed:0']);
    transport.snapshot = snapshot(4, [factory.create('restored:0')]); await client.resync();
    expect(client.snapshot.value.rows.map(row => row.key)).toEqual(['restored:0']);
    client.stop();
  });

  it('accepts a same-generation visible resync and rejects delayed IPC, push, and action snapshots', async() => {
    // risk: an older async delivery can overwrite fresher displayed task state or a same-generation resync can be discarded.
    const factory = new RowFactory();
    const initial = revisionedSnapshot(11, 1, [factory.create('visible:0')]);
    const transport = new FakeTransport(initial);
    const host = new FakeHost();
    const client = new AgentStateClient(transport, host);
    await client.start();
    const presenter = new ThreadAgentActivityPresenter();
    expect(presenter.project(client.snapshot.value, 'root').agents[0].state).toBe('working');

    const refreshedRow = { ...factory.create('visible:0'), state: 'quiet' as const, stateReason: 'No recent activity' };
    const refreshed = revisionedSnapshot(11, 2, [refreshedRow]);
    transport.snapshot = refreshed;
    host.trigger('focus');
    await client.resync();
    expect(client.snapshot.value).toMatchObject(refreshed);
    expect(presenter.project(client.snapshot.value, 'root').agents[0].state).toBe('quiet');

    const delayedIpc = deferred<AgentStateSnapshot>();
    transport.snapshotReader = () => delayedIpc.promise;
    host.triggerDocument('visibilitychange');
    const ipcPending = client.resync();
    const latest = revisionedSnapshot(12, 1, [{
      ...refreshedRow, state: 'done', stateReason: null, endedAt: '2026-11-04T20:00:00.000Z', canMessage: false, canStop: false,
    }]);
    transport.push(latest);
    delayedIpc.resolve(refreshed);
    await ipcPending;

    transport.push(refreshed);
    transport.result = { ok: false, stale: true, snapshot: refreshed };
    await new AgentActionController(transport, client).message({ ...refreshedRow, canMessage: true }, 'continue');

    expect(client.snapshot.value).toMatchObject(latest);
    expect(presenter.project(client.snapshot.value, 'root').agents[0].state).toBe('done');
    client.stop();
  });
});

describe('AgentActionController', () => {
  it('gates message actions and applies a stale action snapshot without an error', async() => {
    // risk: actions sent to ended agents
    const factory = new RowFactory(); const row = factory.create('target:0'); row.canMessage = false; const transport = new FakeTransport(snapshot(1, [row])); const client = new AgentStateClient(transport, new FakeHost()); await client.start(); const controller = new AgentActionController(transport, client);
    expect(controller.canMessage(row)).toBe(false);
    transport.result = { ok: false, stale: true, snapshot: snapshot(2, []) };
    const result = await controller.message({ ...row, canMessage: true }, 'continue');
    expect(result.stale).toBe(true); expect(result.error).toBeUndefined(); expect(client.snapshot.value.rows).toEqual([]);
    expect(client.snapshot.value.rows.some(current => current.canMessage)).toBe(false);
    client.stop();
  });
});


describe('AgentStateRowPresenter', () => {
  it('renders a human-killed row with its durable attribution', () => {
    // risk: stop attribution disappears when renderer rows switch to state snapshots
    const row = new RowFactory().create('killed:0');
    Object.assign(row, { state: 'stopped', stoppedBy: 'human', stopReason: 'operator requested', killedByHuman: true });
    const presenter = new AgentStateRowPresenter(new StopAttributionFormatter());
    expect(presenter.statusLabel(row)).toBe('Killed by human');
    expect(presenter.stopAttribution(row)).toBe('Killed by human — operator requested');
  });
});
