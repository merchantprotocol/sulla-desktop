// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../Support/TestHomeEnv';

import type {
  GuestRuntimeFilePort,
  ProviderTransportContext,
} from '@pkg/agent/languagemodels/ProviderExecutionTransport';

/** Synthetic GuestRuntimeFilePort recording provider file writes and cleanup without invoking GuestRuntimeTransport. */
class RecordingGuestRuntimeFilePort implements GuestRuntimeFilePort {
  readonly createdPrefixes: string[] = [];
  readonly writes: Array<{ target: string; data: string | Buffer; mode: number }> = [];
  readonly removals: string[] = [];

  constructor(private readonly createdDir = '/mnt/data/sulla/runtime/provider-transport/file-synthetic') {}

  async createProviderFileDirectory(prefix: string): Promise<string> {
    this.createdPrefixes.push(prefix);

    return this.createdDir;
  }

  async writeFileAtomic(target: string, data: string | Buffer, mode: number): Promise<void> {
    this.writes.push({ target, data, mode });
  }

  async removePathAtomic(target: string): Promise<void> {
    this.removals.push(target);
  }
}

function syntheticGuestContext(): ProviderTransportContext {
  return {
    runtime:        'guest',
    provider:       'codex',
    conversationId: 'conv-synthetic-boundary',
    auth:           { kind: 'guest-host' },
  };
}

describe('ProviderExecutionTransport & jobRegistry container-boundary isolation', () => {
  afterEach(() => {
    vi.doUnmock('@pkg/agent/services/GuestRuntimeTransport');
    vi.doUnmock('@pkg/backend/sullaRuntime/state');
    vi.doUnmock('@pkg/main/SleepPreventionService');
    vi.doUnmock('electron');
    vi.restoreAllMocks();
    vi.resetModules();
  });

  // Story: Sulla Desktop release builds keep the sulla-tools container bootable so that completion recovery and catalog tools work without Electron host modules
  // Asked: 2026-12-17 · Source: RELEASE-1.8.3-PREP-BRIEF.md & ACCEPTANCE-release-1.8.3-prep.md (Chunk C, PR #4150)
  // Catches: ProviderExecutionTransport or jobRegistry re-introducing a static import of GuestRuntimeTransport, Electron host runtime state, or Electron main modules
  it('loads ProviderExecutionTransport and jobRegistry without evaluating GuestRuntimeTransport or Electron host modules', async () => {
    vi.resetModules();

    const evaluatedForbidden: string[] = [];

    vi.doMock('@pkg/agent/services/GuestRuntimeTransport', () => {
      evaluatedForbidden.push('GuestRuntimeTransport');
      throw new Error('GuestRuntimeTransport must not be loaded eagerly in sulla-tools');
    });
    vi.doMock('@pkg/backend/sullaRuntime/state', () => {
      evaluatedForbidden.push('backend/sullaRuntime/state');
      throw new Error('backend/sullaRuntime/state is not bundled in sulla-tools');
    });
    vi.doMock('@pkg/main/SleepPreventionService', () => {
      evaluatedForbidden.push('main/SleepPreventionService');
      throw new Error('main/SleepPreventionService is not bundled in sulla-tools');
    });
    vi.doMock('electron', () => {
      evaluatedForbidden.push('electron');
      throw new Error('Electron failed to install correctly');
    });

    const transportMod = await import('@pkg/agent/languagemodels/ProviderExecutionTransport');
    const jobRegistryMod = await import('@pkg/agent/tools/agents/jobRegistry');

    expect(evaluatedForbidden).toEqual([]);
    expect(typeof jobRegistryMod.getPendingCompletions).toBe('function');
    expect(transportMod.getProviderExecutionTransport().runtime).toBe('guest');

    // Instantiating the lazy port and default guest transport must still defer GuestRuntimeTransport.
    const lazyPort = new transportMod.LazyGuestRuntimeFilePort();
    const transport = new transportMod.GuestProviderExecutionTransport(new transportMod.GuestProviderFileTransport(lazyPort));

    expect(transport.runtime).toBe('guest');
    expect(evaluatedForbidden).toEqual([]);
  });

  // Story: GuestProviderFileTransport operates against an injected GuestRuntimeFilePort so that non-Electron callers never load GuestRuntimeTransport
  // Asked: 2026-12-17 · Source: RELEASE-1.8.3-PREP-BRIEF.md & ACCEPTANCE-release-1.8.3-prep.md (Chunk C, PR #4150)
  // Catches: GuestProviderFileTransport bypassing its injected GuestRuntimeFilePort, leaking path traversal, or failing idempotent disposal
  it('writes and disposes provider files through an injected GuestRuntimeFilePort without loading GuestRuntimeTransport', async () => {
    vi.resetModules();

    let guestRuntimeLoaded = false;

    vi.doMock('@pkg/agent/services/GuestRuntimeTransport', () => {
      guestRuntimeLoaded = true;
      throw new Error('GuestRuntimeTransport should not be loaded when a GuestRuntimeFilePort is injected');
    });

    const { GuestProviderFileTransport } = await import('@pkg/agent/languagemodels/ProviderExecutionTransport');
    const port = new RecordingGuestRuntimeFilePort('/mnt/data/sulla/runtime/provider-transport/file-123');
    const fileTransport = new GuestProviderFileTransport(port);

    const ref = await fileTransport.write({
      context:       syntheticGuestContext(),
      purpose:       'system-prompt',
      suggestedName: 'prompt config?.txt',
      data:          'synthetic-system-prompt',
    });

    expect(guestRuntimeLoaded).toBe(false);
    expect(port.createdPrefixes).toEqual(['file-']);
    expect(path.posix.dirname(ref.path)).toBe('/mnt/data/sulla/runtime/provider-transport/file-123');
    expect(ref.path).toBe('/mnt/data/sulla/runtime/provider-transport/file-123/prompt-config-.txt');
    expect(port.writes).toEqual([
      {
        target: '/mnt/data/sulla/runtime/provider-transport/file-123/prompt-config-.txt',
        data:   'synthetic-system-prompt',
        mode:   0o600,
      },
    ]);

    ref.dispose();
    ref.dispose();
    await Promise.resolve();

    expect(port.removals).toEqual(['/mnt/data/sulla/runtime/provider-transport/file-123']);
    expect(guestRuntimeLoaded).toBe(false);

    // A filename that resolves outside the bounded directory must be rejected before writing.
    await expect(fileTransport.write({
      context:       syntheticGuestContext(),
      purpose:       'attachment',
      suggestedName: '..',
      data:          'escape-attempt',
    })).rejects.toThrow('Provider file escaped its bounded workspace');
    expect(port.writes).toHaveLength(1);
  });

  // Story: LazyGuestRuntimeFilePort defers loading GuestRuntimeTransport until a file operation runs so that container startup stays isolated while guest file writes still delegate properly
  // Asked: 2026-12-17 · Source: RELEASE-1.8.3-PREP-BRIEF.md & ACCEPTANCE-release-1.8.3-prep.md (Chunk C, PR #4150)
  // Catches: LazyGuestRuntimeFilePort eagerly importing GuestRuntimeTransport on module load or failing to delegate directory creation, atomic write, and atomic removal
  it('defers loading GuestRuntimeTransport in LazyGuestRuntimeFilePort until file-port methods are invoked', async () => {
    vi.resetModules();

    let moduleLoadCount = 0;
    const createGuestRuntimeDirectory = vi.fn(async (_root: string, prefix: string) => `/mnt/data/sulla/runtime/provider-transport/${ prefix }abc`);
    const writeGuestFileAtomic = vi.fn(async (_target: string, _data: string | Buffer, _mode?: number) => undefined);
    const removeGuestPathAtomic = vi.fn(async (_target: string) => undefined);

    vi.doMock('@pkg/agent/services/GuestRuntimeTransport', () => {
      moduleLoadCount += 1;

      return {
        GUEST_PROVIDER_FILES_ROOT: '/mnt/data/sulla/runtime/provider-transport',
        createGuestRuntimeDirectory,
        writeGuestFileAtomic,
        removeGuestPathAtomic,
      };
    });

    const { LazyGuestRuntimeFilePort } = await import('@pkg/agent/languagemodels/ProviderExecutionTransport');
    const port = new LazyGuestRuntimeFilePort();

    expect(moduleLoadCount).toBe(0);

    const dir = await port.createProviderFileDirectory('file-');

    expect(moduleLoadCount).toBe(1);
    expect(dir).toBe('/mnt/data/sulla/runtime/provider-transport/file-abc');
    expect(createGuestRuntimeDirectory).toHaveBeenCalledWith('/mnt/data/sulla/runtime/provider-transport', 'file-');

    await port.writeFileAtomic(`${ dir }/mcp.json`, '{"ok":true}', 0o640);
    expect(writeGuestFileAtomic).toHaveBeenCalledWith(`${ dir }/mcp.json`, '{"ok":true}', 0o640);

    await port.writeFileAtomic(`${ dir }/default-mode.txt`, Buffer.from('buf'));
    expect(writeGuestFileAtomic).toHaveBeenCalledWith(`${ dir }/default-mode.txt`, Buffer.from('buf'), 0o600);

    await port.removePathAtomic(dir);
    expect(removeGuestPathAtomic).toHaveBeenCalledWith(dir);
  });
});
