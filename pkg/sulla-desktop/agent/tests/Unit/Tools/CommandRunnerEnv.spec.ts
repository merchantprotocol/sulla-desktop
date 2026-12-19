// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  chmodSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  afterEach, beforeEach, describe, expect, it,
} from 'vitest';

import { withAgentContainerRuntime } from '../../../services/AgentContainerRuntimeRegistry';
import { runCommand } from '../../../tools/util/CommandRunner';

const runtimeBinding = {
  podId: 'agent-pod-42', subject: 'test-agent', jobId: 'job-42', deviceId: 'device-42', workspacePath: '/work',
};

/** Real executable fixture printing selected environment variables to stdout. */
class EnvEchoExecutableFixture {
  readonly directory = mkdtempSync(join(tmpdir(), 'sulla-cmd-env-'));
  readonly executablePath = join(this.directory, 'echo-env');

  constructor() {
    writeFileSync(this.executablePath, `#!/bin/sh
printf 'DOCKER_HOST=%s|DOCKER_CONTEXT=%s|MARKER=%s\\n' "\${DOCKER_HOST:-}" "\${DOCKER_CONTEXT:-}" "\${SULLA_ENV_MARKER:-}"
`, { mode: 0o700 });
    chmodSync(this.executablePath, 0o700);
  }

  dispose(): void {
    rmSync(this.directory, { recursive: true, force: true });
  }
}

describe('CommandRunner host-only env option', () => {
  let fixture: EnvEchoExecutableFixture;
  const savedMarker = process.env.SULLA_ENV_MARKER;
  const savedContext = process.env.DOCKER_CONTEXT;

  beforeEach(() => {
    fixture = new EnvEchoExecutableFixture();
    process.env.SULLA_ENV_MARKER = 'inherited';
    process.env.DOCKER_CONTEXT = 'orbstack';
  });

  afterEach(() => {
    fixture.dispose();
    if (savedMarker === undefined) {
      delete process.env.SULLA_ENV_MARKER;
    } else {
      process.env.SULLA_ENV_MARKER = savedMarker;
    }
    if (savedContext === undefined) {
      delete process.env.DOCKER_CONTEXT;
    } else {
      process.env.DOCKER_CONTEXT = savedContext;
    }
  });

  // Story: Jonathon's host-side Docker commands run via CommandRunner receive the pinned Sulla env without leaking host env into container or VM spawns
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: CommandRunner ignoring options.env on host spawns or mistakenly applying host options.env to container/VM targets
  it('applies options.env only on host spawns and ignores it for container and VM targets', async() => {
    const hostResult = await runCommand(fixture.executablePath, [], {
      env: {
        PATH:             process.env.PATH,
        DOCKER_HOST:      'unix:///tmp/sulla-rt/docker.sock',
        SULLA_ENV_MARKER: 'pinned-host',
      },
    });

    expect(hostResult.exitCode).toBe(0);
    expect(hostResult.stdout.trim()).toBe('DOCKER_HOST=unix:///tmp/sulla-rt/docker.sock|DOCKER_CONTEXT=|MARKER=pinned-host');

    const containerResult = await withAgentContainerRuntime(runtimeBinding, () => runCommand(
      'echo', ['hi'], {
        runInGuest:  true,
        runtimePath: fixture.executablePath,
        env:         {
          PATH:             process.env.PATH,
          DOCKER_HOST:      'unix:///tmp/should-not-apply.sock',
          SULLA_ENV_MARKER: 'must-not-leak',
        },
      },
    ));

    expect(containerResult.exitCode).toBe(0);
    expect(containerResult.stdout.trim()).toContain('MARKER=inherited');
    expect(containerResult.stdout.trim()).not.toContain('must-not-leak');
    expect(containerResult.stdout.trim()).not.toContain('should-not-apply');

    const vmResult = await withAgentContainerRuntime(runtimeBinding, () => runCommand(
      'echo', ['hi'], {
        target:      'vm',
        runtimePath: fixture.executablePath,
        env:         {
          PATH:             process.env.PATH,
          DOCKER_HOST:      'unix:///tmp/should-not-apply.sock',
          SULLA_ENV_MARKER: 'must-not-leak',
        },
      },
    ));

    expect(vmResult.exitCode).toBe(0);
    expect(vmResult.stdout.trim()).toContain('MARKER=inherited');
    expect(vmResult.stdout.trim()).not.toContain('must-not-leak');
    expect(vmResult.stdout.trim()).not.toContain('should-not-apply');
  });
});
