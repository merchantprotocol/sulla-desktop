// SPDX-License-Identifier: GPL-2.0-or-later
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerEventStream, GuestDockerEventSource } from '@pkg/agent/services/AgentContainerEventStream';
import { AgentRuntimeWorkloads } from '@pkg/agent/services/AgentRuntimeWorkloads';

function fakeSpawn() {
  const proc: any = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, killed: false, kill: vi.fn() });
  const spawn = vi.fn(() => proc);
  return { proc, spawn };
}
const ev = (workload: string | undefined, name: string, action = 'die') =>
  JSON.stringify({ Action: action, Actor: { Attributes: { name, ...(workload ? { 'com.sulla.workload': workload } : {}) } } }) + '\n';

describe('GuestDockerEventSource', () => {
  // Story: A shared-workspace container dying is noticed, but unrelated containers' events are not delivered as agent events
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-b
  // Catches: label filters ANDed (agent XOR shared-workspace seen) or other workloads leaking into the agent stream
  it('filters on the label key only and delivers agent + shared-workspace events, dropping other workloads', () => {
    const { proc, spawn } = fakeSpawn();
    const lines: string[] = [];
    new GuestDockerEventSource(() => 'rt', spawn as any).open(l => lines.push(l), () => undefined);
    const args = (spawn.mock.calls[0] as any[])[1] as string[];
    const labelFilters = args.filter((a, i) => args[i - 1] === '--filter' && a.startsWith('label='));
    expect(labelFilters).toEqual(['label=com.sulla.workload']);

    proc.stdout.write(ev('agent', 'sulla-agent-1') + ev('shared-workspace', 'sulla-ws-acme--widgets') + ev('memory-writer', 'other') + ev(undefined, 'cli-check'));
    expect(lines.map(l => JSON.parse(l).Actor.Attributes.name)).toEqual(['sulla-agent-1', 'sulla-ws-acme--widgets']);
  });
});

describe('AgentContainerEventStream.reconcile', () => {
  // Story: A running shared workspace is never reported "gone", and a missing one is
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-b
  // Catches: reconcile listing only workload=agent, so every shared session's liveness check says its container disappeared
  it('lists agent then shared-workspace; running sulla-ws-* is not reported missing, an absent one is', async() => {
    const listed: string[] = [];
    const state = {
      list: vi.fn(async(label: string) => {
        listed.push(label);
        return label.endsWith('=shared-workspace') ? [{ Names: 'sulla-ws-acme--widgets', State: 'running' }] : [{ Names: 'sulla-agent-1', State: 'running' }];
      }),
      inspect: vi.fn(),
    };
    const { spawn } = fakeSpawn();
    const stream = new AgentContainerEventStream(new GuestDockerEventSource(() => 'rt', spawn as any), state as any);
    const gone: Array<[string, unknown]> = [];
    stream.subscribe('sulla-ws-acme--widgets', d => gone.push(['ws', d]));
    stream.subscribe('sulla-agent-1', d => gone.push(['agent', d]));
    stream.subscribe('sulla-ws-other--repo', d => gone.push(['missing', d]));
    await vi.waitFor(() => expect(gone.length).toBe(1));
    expect(listed.slice(0, 2)).toEqual(['com.sulla.workload=agent', 'com.sulla.workload=shared-workspace']);
    expect(gone).toEqual([['missing', expect.objectContaining({ source: 'reconcile', missing: true })]]);
    stream.shutdown();
  });

  // Story: Same (liveness for a stopped container is still detected)
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-b
  // Catches: an exited shared-workspace row treated as alive
  it('reports an exited shared-workspace container as gone but not missing', async() => {
    const state = {
      list: vi.fn(async(label: string) => label.endsWith('=shared-workspace') ? [{ Names: '/sulla-ws-a--b', State: 'exited' }] : []),
      inspect: vi.fn(),
    };
    const { spawn } = fakeSpawn();
    const stream = new AgentContainerEventStream(new GuestDockerEventSource(() => 'rt', spawn as any), state as any, undefined, undefined, undefined, undefined, AgentRuntimeWorkloads.ALL);
    const gone: any[] = [];
    stream.subscribe('sulla-ws-a--b', d => gone.push(d));
    await vi.waitFor(() => expect(gone.length).toBe(1));
    expect(gone[0]).toMatchObject({ source: 'reconcile', missing: false, status: 'exited' });
    stream.shutdown();
  });
});
