// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const docker = vi.hoisted(() => ({
  imageId: '',
  container: null as null | { version: string; running: boolean; imageId: string },
  calls: [] as string[][],
  createdImages: [] as string[],
}));

vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: vi.fn((_command: string, argv: string[]) => {
    const args = argv.slice(2);
    docker.calls.push(args);
    let stdout = '';
    let stderr = '';
    let code = 0;

    if (args[0] === 'docker' && args[1] === 'image' && args[2] === 'inspect') {
      stdout = `${ docker.imageId }\n`;
    } else if (args[0] === 'docker' && args[1] === 'inspect' && args.at(-1) === 'sulla-host-relay') {
      if (!docker.container) {
        stderr = 'No such object: sulla-host-relay';
        code = 1;
      } else {
        stdout = `${ docker.container.version } ${ docker.container.running } ${ docker.container.imageId }\n`;
      }
    } else if (args[0] === 'docker' && args[1] === 'rm') {
      docker.container = null;
    } else if (args[0] === 'docker' && args[1] === 'run') {
      const versionLabel = args.find((arg, index) => args[index - 1] === '--label' && arg.startsWith('com.sulla.host-relay.version='));
      const image = args[args.indexOf('--entrypoint') + 2];
      const resolvedId = /^sha256:[a-f0-9]{64}$/i.test(image) ? image.toLowerCase() : docker.imageId;

      docker.container = { version: versionLabel!.split('=')[1], running: true, imageId: resolvedId };
      docker.createdImages.push(image);
    } else if (args[0] === 'docker' && args[1] === 'start' && docker.container) {
      docker.container.running = true;
    }

    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });

    queueMicrotask(() => {
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      child.emit('close', code);
    });
    return child;
  }),
}));

vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test' } } }));
vi.mock('@pkg/backend/sullaRuntime/state', async original => ({
  ...await original<typeof import('@pkg/backend/sullaRuntime/state')>(),
  isSullaRuntimeActive: () => false,
}));

import { startHostRelay } from '../../../services/AgentContainerLauncher';

const imageId = (value: string) => `sha256:${ value.repeat(64) }`;
const oldImage = 'ghcr.io/praxeic/sulla-agent:sha-97a2497d';
const currentImage = 'ghcr.io/praxeic/sulla-agent:sha-b1332927';
const currentImageAlias = 'ghcr.io/praxeic/sulla-agent:current';

beforeEach(() => {
  docker.imageId = imageId('a');
  docker.container = null;
  docker.calls = [];
  docker.createdImages = [];
});

describe('host relay base-image reconciliation', () => {
  it('reuses a running relay when the tag and resolved image ID still match', async() => {
    // risk: false-positive recreation discards the host relay on every startup
    await startHostRelay(currentImage);
    await startHostRelay(currentImage);

    expect(docker.createdImages).toEqual([currentImage]);
    expect(docker.calls.filter(args => args[0] === 'docker' && args[1] === 'rm')).toHaveLength(1);
  });

  it('reuses a running relay when a different tag resolves to the same image ID', async() => {
    // risk: tag aliases of the same image should not recreate a multi-GB relay container
    await startHostRelay(currentImage);
    await startHostRelay(currentImageAlias);

    expect(docker.createdImages).toEqual([currentImage]);
    expect(docker.calls.filter(args => args[0] === 'docker' && args[1] === 'rm')).toHaveLength(1);
  });

  it('recreates when the base image drifts even though the relay code version matches', async() => {
    // risk: Desktop upgrades leave a relay pinning a superseded agent image and its disk layers
    docker.imageId = imageId('b');
    await startHostRelay(oldImage);
    const oldRelayVersion = docker.container?.version;

    docker.imageId = imageId('c');
    await startHostRelay(currentImage);

    expect(docker.createdImages).toEqual([oldImage, currentImage]);
    expect(docker.container?.imageId).toBe(imageId('c'));
    expect(docker.container?.version).toBe(oldRelayVersion);
  });

  it('replaces a legacy version-only relay once, then reuses the current image', async() => {
    // risk: pre-fix containers have only com.sulla.host-relay.version and otherwise remain pinned forever
    await startHostRelay(currentImage);
    const codeVersion = docker.container!.version;
    docker.container = { version: codeVersion, running: true, imageId: imageId('b') };
    docker.imageId = imageId('d');
    docker.createdImages = [];
    docker.calls = [];

    await startHostRelay(currentImage);
    await startHostRelay(currentImage);

    expect(docker.createdImages).toEqual([currentImage]);
    expect(docker.container?.imageId).toBe(imageId('d'));
    expect(docker.calls.filter(args => args[0] === 'docker' && args[1] === 'rm')).toHaveLength(1);
  });

  it('uses an already-resolved sha256 image ID directly without calling docker image inspect', async() => {
    // risk: ensureAgentImage() returns sha256:... directly; re-inspecting it fails when only tags are cached or mocked
    const firstId = imageId('1');
    const secondId = imageId('2');

    await startHostRelay(firstId);
    await startHostRelay(firstId);
    expect(docker.createdImages).toEqual([firstId]);
    expect(docker.calls.filter(args => args[0] === 'docker' && args[1] === 'image' && args[2] === 'inspect')).toHaveLength(0);

    await startHostRelay(secondId);
    expect(docker.createdImages).toEqual([firstId, secondId]);
    expect(docker.container?.imageId).toBe(secondId);
    expect(docker.calls.filter(args => args[0] === 'docker' && args[1] === 'image' && args[2] === 'inspect')).toHaveLength(0);
  });
});
