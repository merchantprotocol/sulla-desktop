// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../Support/TestHomeEnv';

import type { TranscriptAcceptOutcome } from '@pkg/agent/services/AgentTranscriptDirectWriter';
import type { AgentTranscriptRuntimePort } from '@pkg/agent/services/AgentTranscriptRuntime';
import type { SealedTranscriptEvent } from '@pkg/agent/services/AgentTranscriptWalletSeal';
import type { LegacyTranscriptImportCounts } from '@pkg/agent/services/LegacyTranscriptImporter';
import type { Settings } from '@pkg/config/settings';

/** Minimal in-memory transcript runtime port so SullaLogger can be exercised without Postgres. */
class InMemoryTranscriptRuntimePort implements AgentTranscriptRuntimePort {
  readonly accepted: Array<{ threadId: string; sealed: SealedTranscriptEvent }> = [];

  seal(_threadId: string, event: Record<string, unknown>): SealedTranscriptEvent {
    return { event, excluded: 0 };
  }

  accept(threadId: string, sealed: SealedTranscriptEvent): TranscriptAcceptOutcome {
    this.accepted.push({ threadId, sealed });

    return 'queued';
  }

  async flushThread(_threadId: string): Promise<boolean> {
    return true;
  }

  async flushAll(): Promise<boolean> {
    return true;
  }

  async flushThreadForRead(_threadId: string): Promise<boolean> {
    return true;
  }

  async flushAllForRead(): Promise<boolean> {
    return true;
  }

  forgetPromptState(_threadId: string): void {
    // No-op in synthetic test runtime.
  }

  async backfill(): Promise<LegacyTranscriptImportCounts> {
    return { files: 0, lines: 0, inserted: 0, skipped: 0, malformed: 0, errors: 0 };
  }
}

describe('agent-core Electron module-boundary isolation', () => {
  const tempDirs: string[] = [];
  const originalSullaHome = process.env.SULLA_HOME_DIR;

  afterEach(() => {
    if (originalSullaHome === undefined) {
      delete process.env.SULLA_HOME_DIR;
    } else {
      process.env.SULLA_HOME_DIR = originalSullaHome;
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    vi.doUnmock('electron');
    vi.doUnmock('@pkg/config/settingsImpl');
    vi.restoreAllMocks();
    vi.resetModules();
  });

  // Story: Non-Electron Node runtimes can import agent-core logging and version modules without crashing on Electron binary installation
  // Asked: 2026-12-17 · Source: RELEASE-1.8.3-PREP-BRIEF.md & ACCEPTANCE-release-1.8.3-prep.md (Chunk D, PR #4152)
  // Catches: EngineTrainingLogsSettingsSource, SullaLogger, or utils/version eagerly importing settingsImpl or 'electron' at module load time
  it('imports EngineTrainingLogsSettingsSource, SullaLogger, and utils/version without eagerly evaluating electron or settingsImpl', async () => {
    vi.resetModules();

    const eagerlyEvaluated: string[] = [];

    vi.doMock('electron', () => {
      eagerlyEvaluated.push('electron');
      throw new Error('Electron failed to install correctly');
    });
    vi.doMock('@pkg/config/settingsImpl', () => {
      eagerlyEvaluated.push('settingsImpl');
      throw new Error('Electron failed to install correctly');
    });

    const versionMod = await import('@pkg/utils/version');
    const sourceMod = await import('@pkg/agent/services/trainingLogs/EngineTrainingLogsSettingsSource');
    const preferenceMod = await import('@pkg/agent/services/TrainingLogsPreference');
    const loggerMod = await import('@pkg/agent/services/SullaLogger');

    expect(eagerlyEvaluated).toEqual([]);
    expect(typeof versionMod.AppVersionService).toBe('function');
    expect(typeof versionMod.LazyElectronAppVersionPort).toBe('function');
    expect(typeof sourceMod.EngineTrainingLogsSettingsSource).toBe('function');
    expect(typeof sourceMod.LazyEngineSettingsProvider).toBe('function');
    expect(typeof preferenceMod.TrainingLogsPreference).toBe('function');
    expect(typeof loggerMod.SullaLogger).toBe('function');
  });

  // Story: EngineTrainingLogsSettingsSource reads saved training-log settings lazily in Electron and degrades safely to off in non-Electron Node
  // Asked: 2026-12-17 · Source: RELEASE-1.8.3-PREP-BRIEF.md & ACCEPTANCE-release-1.8.3-prep.md (Chunk D, PR #4152)
  // Catches: EngineTrainingLogsSettingsSource throwing 'Electron failed to install correctly' when reading current() outside Electron, or missing settings values/updates when available
  it('returns undefined safely when settingsImpl/electron is unavailable and reads lazy settings + live updates when available', async () => {
    vi.resetModules();

    vi.doMock('electron', () => {
      throw new Error('Electron failed to install correctly');
    });
    vi.doMock('@pkg/config/settingsImpl', () => {
      throw new Error('Electron failed to install correctly');
    });

    const { EngineTrainingLogsSettingsSource, LazyEngineSettingsProvider } = await import(
      '@pkg/agent/services/trainingLogs/EngineTrainingLogsSettingsSource'
    );
    const { TrainingLogsPreference } = await import('@pkg/agent/services/TrainingLogsPreference');
    const { defaultSettings } = await import('@pkg/config/settings');
    const { default: mainEvents } = await import('@pkg/main/mainEvents');

    // Default source outside Electron must never throw; training logs stay safely off.
    const defaultSource = new EngineTrainingLogsSettingsSource();

    expect(defaultSource.current()).toBeUndefined();

    const preference = new TrainingLogsPreference(defaultSource, () => '/tmp/sulla-default-logs', () => '/tmp/sulla-home');

    expect(preference.isEnabled()).toBe(false);

    // Explicit throwing loader mirrors a non-Electron CJS require('electron') crash.
    const throwingProvider = new LazyEngineSettingsProvider(() => {
      throw new Error('Electron failed to install correctly');
    });

    expect(new EngineTrainingLogsSettingsSource(throwingProvider).current()).toBeUndefined();

    // Available settings loader is deferred until current() is called.
    let loaderCalls = 0;
    const savedSettings: Settings = {
      ...defaultSettings,
      application: {
        ...defaultSettings.application,
        trainingLogs: { enabled: true, directory: '/tmp/synthetic-training-logs' },
      },
    };
    const lazyProvider = new LazyEngineSettingsProvider(() => {
      loaderCalls += 1;

      return { getSettings: () => savedSettings };
    });
    const source = new EngineTrainingLogsSettingsSource(lazyProvider);

    expect(loaderCalls).toBe(0);
    expect(source.current()).toEqual({ enabled: true, directory: '/tmp/synthetic-training-logs' });
    expect(loaderCalls).toBe(1);

    // Subscribing forwards settings-update events from mainEvents.
    const updates: Array<{ enabled?: unknown; directory?: unknown } | undefined> = [];

    source.subscribe(value => updates.push(value));
    mainEvents.emit('settings-update', {
      ...defaultSettings,
      application: {
        ...defaultSettings.application,
        trainingLogs: { enabled: false, directory: '/tmp/updated-training-logs' },
      },
    });

    expect(updates).toEqual([{ enabled: false, directory: '/tmp/updated-training-logs' }]);
  });

  // Story: SullaLogger records topic and sealed conversation events in non-Electron Node without crashing on missing Electron runtime
  // Asked: 2026-12-17 · Source: RELEASE-1.8.3-PREP-BRIEF.md & ACCEPTANCE-release-1.8.3-prep.md (Chunk D, PR #4152)
  // Catches: Constructing or logging through SullaLogger in non-Electron Node crashing with 'Electron failed to install correctly'
  it('exercises SullaLogger with default training-log export wiring in a non-Electron Node environment', async () => {
    vi.resetModules();

    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-electron-isolation-'));

    tempDirs.push(tempHome);
    process.env.SULLA_HOME_DIR = tempHome;

    vi.doMock('electron', () => {
      throw new Error('Electron failed to install correctly');
    });
    vi.doMock('@pkg/config/settingsImpl', () => {
      throw new Error('Electron failed to install correctly');
    });

    const { SullaLogger } = await import('@pkg/agent/services/SullaLogger');
    const { TrainingLogExportWriterFactory } = await import(
      '@pkg/agent/services/trainingLogs/TrainingLogExportWriterFactory'
    );

    const transcript = new InMemoryTranscriptRuntimePort();
    const trainingExport = new TrainingLogExportWriterFactory().create();
    const logger = new SullaLogger(transcript, trainingExport);

    // Use a subconscious_* id so SullaLogger exercises sealing, transcript acceptance, and training-log export checks without DB history writes.
    const accepted = logger.log('subconscious_electron_isolation', {
      ts:      '2026-12-17T00:00:00.000Z',
      type:    'message',
      role:    'user',
      content: 'synthetic-non-electron-event',
    });

    expect(accepted).toBe(true);
    expect(transcript.accepted).toHaveLength(1);
    expect(transcript.accepted[0].threadId).toBe('subconscious_electron_isolation');

    SullaLogger.topic('electron-isolation').info('non-electron-topic-log-ok');

    const topicLogPath = path.join(tempHome, 'logs', 'electron-isolation.log');

    expect(fs.readFileSync(topicLogPath, 'utf8')).toContain('non-electron-topic-log-ok');
  });

  // Story: AppVersionService resolves mock, dev, and packaged versions while falling back cleanly when Electron is absent in plain Node
  // Asked: 2026-12-17 · Source: RELEASE-1.8.3-PREP-BRIEF.md & ACCEPTANCE-release-1.8.3-prep.md (Chunk D, PR #4152)
  // Catches: utils/version crashing with 'Electron failed to install correctly' when imported or queried in non-Electron Node, or failing to lazily resolve packaged Electron versions
  it('falls back cleanly in AppVersionService when Electron is unavailable and resolves Electron lazily when present', async () => {
    vi.resetModules();

    let electronEvaluations = 0;

    vi.doMock('electron', () => {
      electronEvaluations += 1;
      throw new Error('Electron failed to install correctly');
    });

    const { AppVersionService, LazyElectronAppVersionPort } = await import('@pkg/utils/version');
    const runFile = vi.fn().mockResolvedValue({ stdout: 'v1.8.3-2-gabcdef0\n' });

    expect(electronEvaluations).toBe(0);

    // Mock version short-circuits before touching Electron or git.
    const mockService = new AppVersionService({ SULLA_MOCK_VERSION: '1.8.3' }, runFile);

    expect(await mockService.getVersion()).toBe('1.8.3');
    expect(electronEvaluations).toBe(0);
    expect(runFile).not.toHaveBeenCalled();

    // Without Electron installed, getProductionVersion returns '?' and getVersion falls back to git describe.
    const fallbackService = new AppVersionService({}, runFile);

    expect(fallbackService.getProductionVersion()).toBe('?');
    expect(await fallbackService.getVersion()).toBe('v1.8.3-2-gabcdef0');
    expect(runFile).toHaveBeenCalledTimes(1);

    // Direct LazyElectronAppVersionPort non-Electron error handling.
    const unavailablePort = new LazyElectronAppVersionPort(
      () => {
        throw new Error('Electron failed to install correctly');
      },
      async () => {
        throw new Error('Electron failed to install correctly');
      },
    );

    await expect(unavailablePort.resolve()).resolves.toBeUndefined();
    expect(unavailablePort.isPackaged).toBe(false);
    expect(unavailablePort.getApp()).toBeUndefined();
    expect(() => unavailablePort.getVersion()).toThrow('Electron app is unavailable');

    // Direct LazyElectronAppVersionPort ESM async resolution caches the resolved packaged app.
    let asyncLoads = 0;
    const packagedPort = new LazyElectronAppVersionPort(
      () => undefined,
      async () => {
        asyncLoads += 1;

        return { default: { app: { isPackaged: true, getVersion: () => '1.8.3' } } };
      },
    );

    expect(asyncLoads).toBe(0);

    const packagedService = new AppVersionService({}, runFile, packagedPort);

    expect(await packagedService.getVersion()).toBe('1.8.3');
    expect(asyncLoads).toBe(1);

    await packagedPort.resolve();
    expect(asyncLoads).toBe(1);
    expect(packagedPort.isPackaged).toBe(true);
    expect(packagedPort.getVersion()).toBe('1.8.3');
  });
});
