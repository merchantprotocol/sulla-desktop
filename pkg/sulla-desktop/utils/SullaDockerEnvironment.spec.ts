// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import os from 'os';
import path from 'path';

import {
  afterEach, describe, expect, it, vi,
} from 'vitest';

import { SullaDockerEnvironment } from './SullaDockerEnvironment';
import { InstanceEnvironmentConfigurator, requestedInstance } from './instance';

describe('InstanceEnvironmentConfigurator and requestedInstance env threading', () => {
  const originalInstance = process.env.SULLA_INSTANCE;
  const originalRuntimeDir = process.env.SULLA_RUNTIME_DIR;

  afterEach(() => {
    if (originalInstance === undefined) {
      delete process.env.SULLA_INSTANCE;
    } else {
      process.env.SULLA_INSTANCE = originalInstance;
    }
    if (originalRuntimeDir === undefined) {
      delete process.env.SULLA_RUNTIME_DIR;
    } else {
      process.env.SULLA_RUNTIME_DIR = originalRuntimeDir;
    }
  });

  // Story: Jonathon's Sulla instance runtime socket is resolved from an explicit env snapshot without mutating process.env
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: requestedInstance or runtimeDirectory ignoring the passed env or mutating process.env
  it('resolves default and named instance runtime directories from passed env without mutating process.env', () => {
    delete process.env.SULLA_INSTANCE;
    delete process.env.SULLA_RUNTIME_DIR;
    const configurator = new InstanceEnvironmentConfigurator();

    expect(requestedInstance({})).toBe('');
    expect(requestedInstance({ SULLA_INSTANCE: '  qa-2  ' })).toBe('qa-2');
    expect(configurator.runtimeDirectory({})).toBe(
      path.join(os.homedir(), 'Library', 'Application Support', 'Sulla', 'runtime'),
    );
    expect(configurator.runtimeDirectory({ SULLA_INSTANCE: '  firstrun-test  ' })).toBe(
      path.join(os.homedir(), 'Library', 'Application Support', 'Sulla-firstrun-test', 'runtime'),
    );
    expect(process.env.SULLA_INSTANCE).toBeUndefined();
    expect(process.env.SULLA_RUNTIME_DIR).toBeUndefined();
  });
});

describe('SullaDockerEnvironment', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  // Story: Jonathon's macOS Docker CLI calls always target Sulla's runtime socket even when OrbStack or Docker Desktop is active
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: macOS Docker CLI falling back to OrbStack/Docker Desktop via DOCKER_CONTEXT, stale DOCKER_HOST, or TLS vars
  it('fail-closes on macOS to Sulla runtime docker.sock and strips OrbStack/Docker Desktop context and TLS vars', () => {
    const dockerEnv = new SullaDockerEnvironment({
      platform:       'darwin',
      resourcesDir:   '/app/resources',
      integrationDir: '/Users/tester/.sulla-desktop-data/bin',
      socketExists:   () => false,
      baseEnv:        {
        PATH:              '/opt/homebrew/bin:/usr/bin',
        SULLA_RUNTIME_DIR: '  /tmp/sulla-runtime-dir  ',
        DOCKER_CONTEXT:    'orbstack',
        DOCKER_HOST:       'unix:///Users/tester/.orbstack/run/docker.sock',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH:  '/Users/tester/.docker/certs',
        KEEP_ME:           'yes',
      },
    });

    const built = dockerEnv.buildEnv();

    expect(built.DOCKER_HOST).toBe('unix:///tmp/sulla-runtime-dir/docker.sock');
    expect(built).not.toHaveProperty('DOCKER_CONTEXT');
    expect(built).not.toHaveProperty('DOCKER_TLS_VERIFY');
    expect(built).not.toHaveProperty('DOCKER_CERT_PATH');
    expect(built.KEEP_ME).toBe('yes');
  });

  // Story: Jonathon's macOS multi-instance Sulla installs resolve their instance runtime socket when SULLA_RUNTIME_DIR is unset or blank
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: blank SULLA_RUNTIME_DIR or SULLA_INSTANCE failing to thread into instanceConfig.runtimeDirectory
  it('threads SULLA_INSTANCE into instanceConfig.runtimeDirectory on macOS when SULLA_RUNTIME_DIR is unset or whitespace', () => {
    const runtimeDirectory = vi.fn((env: NodeJS.ProcessEnv) => path.join('/instances', env.SULLA_INSTANCE?.trim() || 'default', 'runtime'));
    const dockerEnv = new SullaDockerEnvironment({
      platform:       'darwin',
      resourcesDir:   '/app/resources',
      integrationDir: '/int',
      instanceConfig: { runtimeDirectory },
      baseEnv:        {
        SULLA_RUNTIME_DIR: '   ',
        SULLA_INSTANCE:    'beta',
        DOCKER_CONTEXT:    'desktop-linux',
      },
    });

    expect(dockerEnv.resolveDockerHost()).toBe('unix:///instances/beta/runtime/docker.sock');
    const built = dockerEnv.buildEnv();

    expect(built.DOCKER_HOST).toBe('unix:///instances/beta/runtime/docker.sock');
    expect(built).not.toHaveProperty('DOCKER_CONTEXT');
    expect(runtimeDirectory).toHaveBeenCalledWith(expect.objectContaining({ SULLA_INSTANCE: 'beta' }));
  });

  // Story: Jonathon's Linux host keeps rootless Docker working when no Sulla VM socket exists, and pins only when SULLA_RUNTIME_DIR has docker.sock
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: Linux rootless Docker breaking due to forced macOS socket path or missing socket check
  it('preserves Linux rootless Docker when no Sulla socket exists and pins when SULLA_RUNTIME_DIR/docker.sock exists', () => {
    const noRuntimeDir = new SullaDockerEnvironment({
      platform:       'linux',
      resourcesDir:   '/app/resources',
      integrationDir: '/int',
      socketExists:   () => true,
      baseEnv:        {
        PATH:        '/usr/local/bin:/usr/bin',
        DOCKER_HOST: 'unix:///run/user/1000/docker.sock',
      },
    });

    expect(noRuntimeDir.resolveDockerHost()).toBeUndefined();
    expect(noRuntimeDir.buildEnv().DOCKER_HOST).toBe('unix:///run/user/1000/docker.sock');

    const missingSocket = new SullaDockerEnvironment({
      platform:       'linux',
      resourcesDir:   '/app/resources',
      integrationDir: '/int',
      socketExists:   () => false,
      baseEnv:        {
        SULLA_RUNTIME_DIR: '/var/lib/sulla/runtime',
        DOCKER_CONTEXT:    'rootless',
      },
    });

    expect(missingSocket.resolveDockerHost()).toBeUndefined();
    const missingEnv = missingSocket.buildEnv();

    expect(missingEnv).not.toHaveProperty('DOCKER_HOST');
    expect(missingEnv.DOCKER_CONTEXT).toBe('rootless');

    const socketExists = vi.fn((socketPath: string) => socketPath === '/var/lib/sulla/runtime/docker.sock');
    const presentSocket = new SullaDockerEnvironment({
      platform:       'linux',
      resourcesDir:   '/app/resources',
      integrationDir: '/int',
      socketExists,
      baseEnv:        {
        SULLA_RUNTIME_DIR: '/var/lib/sulla/runtime',
        DOCKER_CONTEXT:    'desktop-linux',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH:  '/certs',
      },
    });

    expect(presentSocket.resolveDockerHost()).toBe('unix:///var/lib/sulla/runtime/docker.sock');
    const pinnedEnv = presentSocket.buildEnv();

    expect(pinnedEnv.DOCKER_HOST).toBe('unix:///var/lib/sulla/runtime/docker.sock');
    expect(pinnedEnv).not.toHaveProperty('DOCKER_CONTEXT');
    expect(pinnedEnv).not.toHaveProperty('DOCKER_TLS_VERIFY');
    expect(pinnedEnv).not.toHaveProperty('DOCKER_CERT_PATH');
  });

  // Story: Jonathon's Docker CLI env enforces strict 6-level DOCKER_HOST/DOCKER_CONTEXT precedence, mutual exclusion, TLS handling, and node-pty string safety
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: emitting both DOCKER_HOST and DOCKER_CONTEXT, whitespace leakage, stripping TLS for tcp:// hosts, or leaking undefined values to node-pty
  it('enforces 6-level precedence, mutual exclusion, TLS preservation for non-unix hosts, and strips undefined values', () => {
    const macEnv = new SullaDockerEnvironment({
      platform:       'darwin',
      resourcesDir:   '/res',
      integrationDir: '/int',
      baseEnv:        {
        SULLA_RUNTIME_DIR: '/tmp/sulla-rt',
        DOCKER_HOST:       'unix:///orbstack.sock',
        DOCKER_CONTEXT:    'orbstack',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH:  '/certs',
        UNDEF_KEY:         undefined,
        DROP_ME:           'stale',
      },
    });

    // Level 1: explicit extraEnv.DOCKER_HOST beats pinned macOS socket; tcp:// keeps TLS vars.
    const explicitTcp = macEnv.buildEnv({
      DOCKER_HOST:    '  tcp://remote.example:2376  ',
      DOCKER_CONTEXT: 'ignored-context',
      DROP_ME:        undefined,
    });

    expect(explicitTcp.DOCKER_HOST).toBe('tcp://remote.example:2376');
    expect(explicitTcp).not.toHaveProperty('DOCKER_CONTEXT');
    expect(explicitTcp.DOCKER_TLS_VERIFY).toBe('1');
    expect(explicitTcp.DOCKER_CERT_PATH).toBe('/certs');
    expect(explicitTcp).not.toHaveProperty('DROP_ME');
    expect(explicitTcp).not.toHaveProperty('UNDEF_KEY');
    expect(Object.values(explicitTcp).every(value => typeof value === 'string')).toBe(true);

    // Level 1 with unix:// strips TLS vars.
    const explicitUnix = macEnv.buildEnv({ DOCKER_HOST: 'unix:///custom/docker.sock' });

    expect(explicitUnix.DOCKER_HOST).toBe('unix:///custom/docker.sock');
    expect(explicitUnix).not.toHaveProperty('DOCKER_TLS_VERIFY');
    expect(explicitUnix).not.toHaveProperty('DOCKER_CERT_PATH');

    // Level 2: pinned macOS socket beats extraEnv.DOCKER_CONTEXT and respects extraEnv.SULLA_RUNTIME_DIR.
    const pinnedOverContext = macEnv.buildEnv({
      SULLA_RUNTIME_DIR: '/tmp/override-rt',
      DOCKER_CONTEXT:    'desktop-linux',
    });

    expect(pinnedOverContext.DOCKER_HOST).toBe('unix:///tmp/override-rt/docker.sock');
    expect(pinnedOverContext).not.toHaveProperty('DOCKER_CONTEXT');

    // Levels 3-6 on Linux (no pinned socket).
    const linuxEnv = new SullaDockerEnvironment({
      platform:       'linux',
      resourcesDir:   '/res',
      integrationDir: '/int',
      socketExists:   () => false,
      baseEnv:        {
        DOCKER_HOST:       'tcp://base.example:2376',
        DOCKER_CONTEXT:    'base-ctx',
        DOCKER_TLS_VERIFY: '1',
        DOCKER_CERT_PATH:  '/certs',
      },
    });

    // Level 3: extraEnv.DOCKER_CONTEXT beats baseEnv.DOCKER_HOST and baseEnv.DOCKER_CONTEXT.
    const extraCtxWins = linuxEnv.buildEnv({ DOCKER_CONTEXT: 'custom-ctx' });

    expect(extraCtxWins.DOCKER_CONTEXT).toBe('custom-ctx');
    expect(extraCtxWins).not.toHaveProperty('DOCKER_HOST');
    expect(extraCtxWins.DOCKER_TLS_VERIFY).toBe('1');

    // Level 4: baseEnv.DOCKER_HOST beats baseEnv.DOCKER_CONTEXT (mutual exclusion).
    const baseHostWins = linuxEnv.buildEnv();

    expect(baseHostWins.DOCKER_HOST).toBe('tcp://base.example:2376');
    expect(baseHostWins).not.toHaveProperty('DOCKER_CONTEXT');

    // Level 5: clearing base DOCKER_HOST via extraEnv falls through to baseEnv.DOCKER_CONTEXT.
    const baseCtxFallback = linuxEnv.buildEnv({ DOCKER_HOST: undefined });

    expect(baseCtxFallback).not.toHaveProperty('DOCKER_HOST');
    expect(baseCtxFallback.DOCKER_CONTEXT).toBe('base-ctx');

    // Level 6: whitespace-only values are normalized to deleted.
    const whitespaceCleared = linuxEnv.buildEnv(
      { DOCKER_HOST: '   ', DOCKER_CONTEXT: '\t ' },
      { DOCKER_HOST: '   ', DOCKER_CONTEXT: '  ' },
    );

    expect(whitespaceCleared).not.toHaveProperty('DOCKER_HOST');
    expect(whitespaceCleared).not.toHaveProperty('DOCKER_CONTEXT');
  });

  // Story: Jonathon's macOS Docker CLI resolves Sulla's bundled docker/compose ahead of Homebrew, while Linux preserves user PATH order and Windows omits Unix fallbacks
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: wrong PATH precedence picking Homebrew/OrbStack docker CLI on macOS, duplicate entries, or Unix paths leaking on Windows
  it('orders bundled Sulla CLI dirs first on macOS, preserves existing PATH first on Linux, and omits Unix fallbacks on Windows', () => {
    const macEnv = new SullaDockerEnvironment({
      platform:       'darwin',
      resourcesDir:   '/res',
      integrationDir: '/int',
    });
    const macEntries = macEnv.buildPath('/opt/homebrew/bin:: /usr/bin :/res/darwin/bin').split(path.delimiter);

    expect(macEntries.slice(0, 4)).toEqual([
      path.join('/res', 'darwin', 'bin'),
      path.join('/res', 'darwin', 'docker-cli-plugins'),
      '/int',
      '/opt/homebrew/bin',
    ]);
    expect(macEntries).toContain('/usr/local/bin');
    expect(macEntries).toContain('/opt/homebrew/sbin');
    expect(new Set(macEntries).size).toBe(macEntries.length);

    const linuxEnv = new SullaDockerEnvironment({
      platform:       'linux',
      resourcesDir:   '/res',
      integrationDir: '/int',
    });
    const linuxEntries = linuxEnv.buildPath('/custom/bin:/usr/bin').split(path.delimiter);

    expect(linuxEntries[0]).toBe('/custom/bin');
    expect(linuxEntries.indexOf('/custom/bin')).toBeLessThan(linuxEntries.indexOf(path.join('/res', 'linux', 'bin')));
    expect(linuxEntries).toContain('/usr/local/bin');

    const winEnv = new SullaDockerEnvironment({
      platform:       'win32',
      resourcesDir:   '/res',
      integrationDir: '/int',
    });

    expect(winEnv.resolveDockerHost({ SULLA_RUNTIME_DIR: '/tmp/rt' })).toBeUndefined();
    const winEntries = winEnv.buildPath('/existing/bin').split(path.delimiter);

    expect(winEntries[0]).toBe('/existing/bin');
    expect(winEntries).toContain(path.join('/res', 'win32', 'bin'));
    expect(winEntries).not.toContain('/usr/local/bin');
    expect(winEntries).not.toContain('/opt/homebrew/bin');
    expect(winEntries).not.toContain('/opt/homebrew/sbin');
    expect(winEntries).not.toContain('/usr/bin');
  });

  // Story: Jonathon's tests and callers stay safe when @pkg/utils/paths is partially mocked without resources or integration fields
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: path.join(undefined, ...) throwing or emitting bogus relative 'darwin/bin' PATH entries under partial mocks
  it('guards partial @pkg/utils/paths mocks without throwing or emitting relative platform bin entries', async() => {
    vi.resetModules();
    vi.doMock('@pkg/utils/paths', () => ({ default: {} }));
    const { SullaDockerEnvironment: PartialPathsEnv } = await import('./SullaDockerEnvironment');

    const env = new PartialPathsEnv({
      platform: 'darwin',
      baseEnv:  { SULLA_RUNTIME_DIR: '/tmp/rt', PATH: '/custom/bin' },
    });
    const entries = env.buildEnv().PATH.split(path.delimiter);

    expect(entries).toContain('/custom/bin');
    expect(entries).toContain('/usr/local/bin');
    expect(entries.some(entry => entry.startsWith('darwin/'))).toBe(false);
    vi.doUnmock('@pkg/utils/paths');
  });
});
