// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { CliAgentService, type CliAgentSpec } from '../../agent/languagemodels/CliAgentService';
import { ModelCliStartAdmission } from '../../agent/languagemodels/ModelCliStartAdmission';
import type { ProviderExecutionTransport } from '../../agent/languagemodels/ProviderExecutionTransport';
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


class SyntheticProviderProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42;
  killed = false;
  kill():boolean { this.killed = true; return true }
  unref():void {}

  startAndFinish():void {
    queueMicrotask(() => {
      this.emit('spawn');
      queueMicrotask(() => {
        this.stdout.write(`${ JSON.stringify({ terminal: true, finalText: 'ok' }) }\n`);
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
