// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { ClaudeCodeService } from '../../agent/languagemodels/ClaudeCodeService';
import { AntigravityService } from '../../agent/languagemodels/AntigravityService';
import { CliAgentService, type CliAgentSpec } from '../../agent/languagemodels/CliAgentService';
import { CodexService } from '../../agent/languagemodels/CodexService';
import { CursorAgentService } from '../../agent/languagemodels/CursorAgentService';
import { ModelCliStartAdmission } from '../../agent/languagemodels/ModelCliStartAdmission';
import { OpenCodeService } from '../../agent/languagemodels/OpenCodeService';
import type { ProviderExecutionTransport } from '../../agent/languagemodels/ProviderExecutionTransport';
import { agentContainerRuntimeRegistry } from '../../agent/services/AgentContainerRuntimeRegistry';
import { AgentContainerPhysicalStart } from '../../agent/services/AgentContainerPhysicalStart';
import { AgentContainerStartAdmission, type AgentContainerLaunchKind } from '../../agent/services/AgentContainerStartAdmission';
import { WakeAdmission } from './WakeAdmission';
import type { WakeAdmissionTimers } from './WakeAdmissionTypes';

class ManualTime {
  now = 0;
  private sequence = 0;
  private readonly pending = new Map<number, { at:number; callback:() => void }>();

  readonly timers:WakeAdmissionTimers = {
    setTimeout: (callback, milliseconds) => {
      const id = ++this.sequence;
      this.pending.set(id, { at: this.now + milliseconds, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: timer => { this.pending.delete(timer as unknown as number) },
  };

  async advance(milliseconds:number):Promise<void> {
    const target = this.now + milliseconds;
    while (true) {
      const next = [...this.pending.entries()].sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
      if (!next || next[1].at > target) break;
      this.now = next[1].at;
      this.pending.delete(next[0]);
      next[1].callback();
      await settle();
    }
    this.now = target;
    await settle();
  }
}

async function settle():Promise<void> {
  for (let index = 0; index < 60; index++) await Promise.resolve();
}

function admissionHarness() {
  const time = new ManualTime();
  const admission = new WakeAdmission({
    maxPhysicalLaunches: 3,
    maxAutomaticContainerStartsPerWindow: 2,
    automaticContainerWindowMs: 10_000,
    startupProtectionMs: 60_000,
    wakeProtectionMs: 60_000,
  }, { now: () => time.now }, time.timers);
  return { admission, time };
}

type Release = () => void;

async function holdThreePhysicalLaunches(admission:WakeAdmission):Promise<Release[]> {
  const releases:Release[] = [];
  for (let index = 0; index < 3; index++) {
    void admission.admitStart({ kind: 'model-cli' }, () => new Promise<void>(resolve => releases.push(resolve)));
  }
  await settle();
  expect(admission.status()).toMatchObject({ activeLaunches: 3 });
  return releases;
}

async function spendAutomaticWakeWindow(admission:WakeAdmission):Promise<void> {
  await Promise.all([
    admission.admitStart({ kind: 'container', priority: 'automatic' }, async() => undefined),
    admission.admitStart({ kind: 'container', priority: 'automatic' }, async() => undefined),
  ]);
  await settle();
}

async function expectStartWaitsThenRuns(
  start:() => Promise<unknown>,
  physicalStarts:unknown[],
  release:() => void,
):Promise<void> {
  const pending = start();
  await settle();
  expect(physicalStarts).toHaveLength(0);
  release();
  await settle();
  await pending;
  expect(physicalStarts).toHaveLength(1);
}

async function expectStartWaitsThenAttempts(
  start:() => Promise<unknown>,
  physicalStarts:unknown[],
  release:() => void,
):Promise<void> {
  const pending = start().catch(() => undefined);
  await settle();
  expect(physicalStarts).toHaveLength(0);
  release();
  await settle();
  await pending;
  expect(physicalStarts).toHaveLength(1);
}


class SyntheticProviderProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42;
  killed = false;
  kill():boolean { this.killed = true; return true }
  unref():void {}

  startAndFinish(events:unknown[] = [{ terminal: true, finalText: 'ok' }]):void {
    queueMicrotask(() => {
      this.emit('spawn');
      queueMicrotask(() => {
        for (const event of events) this.stdout.write(`${ JSON.stringify(event) }\n`);
        this.stdout.end();
        this.stderr.end();
        this.emit('close', 0, null);
      });
    });
  }
}

const CLI_SPEC:CliAgentSpec = {
  id: 'antigravity',
  name: 'Synthetic CLI',
  autoModel: 'synthetic-auto',
  missingMessage: 'missing',
  contextWindow: 10_000,
  containerProvider: 'antigravity',
  containerBinary: '/opt/provider/bin/synthetic',
  buildArgs: () => ['run'],
  parseEvent: event => event,
  isResumeFailure: () => false,
};

function containerTransport(physicalStarts:SyntheticProviderProcess[]):ProviderExecutionTransport {
  return {
    runtime: 'container',
    context: async() => ({
      runtime: 'container', provider: 'antigravity', conversationId: 'w3', workspaceRoot: '/workspace',
      auth: { kind: 'broker', opaqueConfigRef: 'opaque-w3' },
      session: {
        opaqueProviderConfigRef: 'opaque-w3',
        providerConfig: { opaqueConfigRef: 'opaque-w3', baseUrl: 'http://provider.invalid', environment: {} },
      },
    }),
    spawn: () => {
      const process = new SyntheticProviderProcess();
      physicalStarts.push(process);
      process.startAndFinish();
      return process as never;
    },
    terminate: async() => undefined,
    files: { write: async() => ({ path: '/synthetic', dispose: () => undefined }) },
  };
}

function providerTransport(provider:'claude-code' | 'codex', physicalStarts:SyntheticProviderProcess[]):ProviderExecutionTransport {
  const environment:Readonly<Record<string, string>> = provider === 'codex'
    ? { SULLA_PROVIDER_BRIDGE_TOKEN: 'synthetic-token' }
    : { ANTHROPIC_API_KEY: 'synthetic-key', ANTHROPIC_BASE_URL: 'http://provider.invalid' };
  return {
    runtime: 'container',
    context: async input => ({
      runtime: 'container', provider, conversationId: input.conversationId, workspaceRoot: '/workspace',
      auth: { kind: 'broker', opaqueConfigRef: `opaque-${ provider }` },
      session: {
        opaqueProviderConfigRef: `opaque-${ provider }`,
        providerConfig: { opaqueConfigRef: `opaque-${ provider }`, baseUrl: 'http://provider.invalid', environment },
      },
    }),
    spawn: () => {
      const process = new SyntheticProviderProcess();
      physicalStarts.push(process);
      process.startAndFinish(provider === 'claude-code'
        ? [{ type: 'result', result: 'ok', is_error: false }]
        : [{ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }, { type: 'turn.completed', usage: {} }]);
      return process as never;
    },
    terminate: async() => undefined,
    files: { write: async request => ({ path: `/synthetic/${ request.suggestedName }`, dispose: () => undefined }) },
  };
}

let currentProviderRig: { admission:WakeAdmission; physicalStarts:SyntheticProviderProcess[] } | undefined;
function providerDependencies(provider:'claude-code' | 'codex') {
  if (!currentProviderRig) throw new Error('provider rig not initialized');
  return {
    spawnAdmission: new ModelCliStartAdmission(() => currentProviderRig!.admission),
    transportProvider: () => providerTransport(provider, currentProviderRig!.physicalStarts),
  };
}

describe('W3 real model-CLI public start paths', () => {
  // Story: Jonathon can wake his fanless Mac without every waiting model CLI physically starting at once
  // Asked: 2026-12-23 · Source: Wake safeguards actually hold epic W3
  // Catches: CliAgentService container transport bypassing the shared three-physical-launch admission gate
  it('holds CliAgentService container transport at chatStream until a physical slot frees', async() => {
    const { admission, time } = admissionHarness();
    await time.advance(60_000);
    const releases = await holdThreePhysicalLaunches(admission);
    const physicalStarts:SyntheticProviderProcess[] = [];
    const service = new CliAgentService(CLI_SPEC, undefined, {
      spawnAdmission: new ModelCliStartAdmission(() => admission),
      transportProvider: () => containerTransport(physicalStarts),
    });

    await expectStartWaitsThenRuns(
      () => service.chatStream([{ role: 'user', content: 'synthetic turn' }], { onToken: vi.fn() }, { conversationId: 'w3' }),
      physicalStarts,
      releases.shift()!,
    );
    for (const release of releases) release();
  });

  // Story: Jonathon can wake his fanless Mac without Claude or Codex bypassing the shared physical-start ceiling
  // Asked: 2026-12-23 · Source: Wake safeguards actually hold epic W3
  // Catches: either concrete provider calling transport.spawn before shared admission frees a slot
  it.each([
    ['ClaudeCodeService', 'claude-code', () => new ClaudeCodeService(undefined, undefined, undefined, undefined, undefined, undefined, providerDependencies('claude-code'))],
    ['CodexService', 'codex', () => new CodexService(undefined, undefined, undefined, undefined, undefined, undefined, providerDependencies('codex'))],
  ] as const)('holds %s at chatStream until a physical slot frees', async(_name, _provider, createService) => {
    const harness = admissionHarness();
    await harness.time.advance(60_000);
    currentProviderRig = { admission: harness.admission, physicalStarts: [] };
    const rig = currentProviderRig;
    const releases = await holdThreePhysicalLaunches(rig.admission);
    const service = createService();
    await expectStartWaitsThenRuns(
      () => service.chatStream([
        { role: 'system', content: 'Synthetic system instructions.' },
        { role: 'user', content: 'Synthetic turn.' },
      ], { onToken: vi.fn() }, { conversationId: `w3-${ _provider }` }),
      rig.physicalStarts,
      releases.shift()!,
    );
    for (const release of releases) release();
  });

  // Story: Jonathon can wake his fanless Mac without concrete CLI providers bypassing the shared physical-start ceiling
  // Asked: 2026-12-23 · Source: Wake safeguards actually hold epic W3
  // Catches: OpenCodeService or CursorAgentService dropping the injected admission dependency before transport.spawn
  it.each([
    ['OpenCodeService', (dependencies:ConstructorParameters<typeof CliAgentService>[2]) => new OpenCodeService(undefined, dependencies)],
    ['CursorAgentService', (dependencies:ConstructorParameters<typeof CliAgentService>[2]) => new CursorAgentService(undefined, dependencies)],
  ] as const)('holds %s at its public chatStream until a physical slot frees', async(_name, createService) => {
    const { admission, time } = admissionHarness();
    await time.advance(60_000);
    const releases = await holdThreePhysicalLaunches(admission);
    const physicalStarts:SyntheticProviderProcess[] = [];
    const service = createService({
      spawnAdmission: new ModelCliStartAdmission(() => admission),
      transportProvider: () => containerTransport(physicalStarts),
    });

    await expectStartWaitsThenAttempts(
      () => service.chatStream([{ role: 'user', content: 'synthetic turn' }], { onToken: vi.fn() }, { conversationId: `w3-${ _name }` }),
      physicalStarts,
      releases.shift()!,
    );
    for (const release of releases) release();
  });

  // Story: Jonathon can wake his fanless Mac without Antigravity bypassing the shared physical-start ceiling
  // Asked: 2026-12-23 · Source: Wake safeguards actually hold epic W3
  // Catches: AntigravityService dropping startDependencies while entering its authorized container chat path
  it('holds AntigravityService at its authorized public chatStream until a physical slot frees', async() => {
    const { admission, time } = admissionHarness();
    await time.advance(60_000);
    const releases = await holdThreePhysicalLaunches(admission);
    const physicalStarts:SyntheticProviderProcess[] = [];
    const service = new AntigravityService(undefined, undefined, {
      spawnAdmission: new ModelCliStartAdmission(() => admission),
      transportProvider: () => containerTransport(physicalStarts),
    });
    const binding = {
      podId: 'w3-antigravity', subject: 'synthetic-user', agentId: 'synthetic-agent', jobId: 'w3-job', taskIndex: 0,
      threadId: 'w3-antigravity-thread', deviceId: 'synthetic-device', workspacePath: '/workspace',
    };
    const unregister = agentContainerRuntimeRegistry.register(binding);
    const state = {
      messages: [],
      metadata: { threadId: binding.threadId, agentId: binding.agentId, userId: binding.subject },
    } as never;

    try {
      await expectStartWaitsThenAttempts(
        () => agentContainerRuntimeRegistry.withRuntime(binding, () => service.chatStream(
          [{ role: 'user', content: 'synthetic turn' }],
          { onToken: vi.fn() },
          { conversationId: 'w3-antigravity', state },
        )),
        physicalStarts,
        releases.shift()!,
      );
    } finally {
      unregister();
      for (const release of releases) release();
    }
  });

  // Story: Jonathon can wake his fanless Mac without every VM-hosted model CLI physically starting at once
  // Asked: 2026-12-23 · Source: Wake safeguards actually hold epic W3
  // Catches: CliAgentService sullaRuntime exec bypassing the shared three-physical-launch admission gate
  it('holds CliAgentService runtime exec at chatStream until a physical slot frees', async() => {
    const { admission, time } = admissionHarness();
    await time.advance(60_000);
    const releases = await holdThreePhysicalLaunches(admission);
    const physicalStarts:SyntheticProviderProcess[] = [];
    const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
      const process = new SyntheticProviderProcess();
      physicalStarts.push(process);
      process.startAndFinish();
      return process as never;
    });
    const service = new CliAgentService({ ...CLI_SPEC, containerProvider: undefined, containerBinary: undefined }, undefined, {
      spawnAdmission: new ModelCliStartAdmission(() => admission),
    });

    try {
      await expectStartWaitsThenRuns(
        () => service.chatStream([{ role: 'user', content: 'synthetic turn' }], { onToken: vi.fn() }, { conversationId: 'w3-vm' }),
        physicalStarts,
        releases.shift()!,
      );
    } finally {
      spawn.mockRestore();
      for (const release of releases) release();
    }
  });

});

const CONTAINER_PRODUCERS = [
  ['chat heartbeat wake', 'chat', { threadId: 'w3-chat' }],
  ['spawn_agent delegated wake', 'delegated', { threadId: 'w3-delegated', isSubAgent: true }],
  ['agents/wait standalone timer wake', 'standalone', { threadId: 'w3-standalone' }],
  ['subconscious memory writer wake', 'standalone', { threadId: 'w3-subconscious', subconsciousSilent: true }],
] as const satisfies readonly (readonly [string, AgentContainerLaunchKind, Record<string, unknown>])[];

describe('W3 real agent-container physical start paths', () => {
  // Story: Jonathon can wake his fanless Mac without chat, delegated, standalone, or subconscious containers all physically starting at once
  // Asked: 2026-12-23 · Source: Wake safeguards actually hold epic W3
  // Catches: any container producer bypassing the shared three-physical-launch admission ceiling at runtime.start
  it.each(CONTAINER_PRODUCERS)('holds the %s physical start until a launch slot frees', async(_producer, kind, metadata) => {
    const { admission, time } = admissionHarness();
    await time.advance(60_000);
    const releases = await holdThreePhysicalLaunches(admission);
    const physicalStarts:string[] = [];
    const start = new AgentContainerPhysicalStart({
      startAdmission: new AgentContainerStartAdmission(admission),
      runtimeDriverFor: containerId => ({
        start: async() => { physicalStarts.push(containerId) },
      }),
    });

    await expectStartWaitsThenRuns(
      () => start.start({
        kind,
        state: { messages: [], metadata } as never,
        signal: undefined,
        containerId: `w3-${ kind }`,
      }),
      physicalStarts,
      releases.shift()!,
    );
    for (const release of releases) release();
  });

  // Story: Jonathon can wake his fanless Mac without automatic container producers stampeding during one wake window
  // Asked: 2026-12-23 · Source: Wake safeguards actually hold epic W3
  // Catches: any container producer reaching runtime.start after the automatic two-start wake-window budget is spent
  it.each(CONTAINER_PRODUCERS)('holds the %s physical start until the automatic wake window renews', async(_producer, kind, metadata) => {
    const { admission, time } = admissionHarness();
    await time.advance(60_000);
    await spendAutomaticWakeWindow(admission);
    const physicalStarts:string[] = [];
    const start = new AgentContainerPhysicalStart({
      startAdmission: new AgentContainerStartAdmission(admission),
      runtimeDriverFor: containerId => ({
        start: async() => { physicalStarts.push(containerId) },
      }),
    });

    const pending = start.start({
      kind,
      state: { messages: [], metadata } as never,
      signal: undefined,
      containerId: `w3-window-${ kind }`,
    });
    await settle();
    expect(physicalStarts).toHaveLength(0);
    await time.advance(10_000);
    await pending;
    expect(physicalStarts).toHaveLength(1);
  });
});
