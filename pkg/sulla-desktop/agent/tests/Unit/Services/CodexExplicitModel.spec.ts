// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

const catalog = vi.hoisted(() => ({
  models: [
    { id: 'codex', name: 'Auto', selectionMode: 'automatic' },
    { id: 'gpt-6-luna', name: 'GPT-6 Luna', selectionMode: 'exact' },
  ] as { id: string; name: string; selectionMode: string }[],
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../../vault-broker', () => ({ usesContainerVaultAuthority: () => false, configuredVaultBrokerProvider: {} }));
vi.mock('../../../languagemodels/guestClaudeBridge', () => ({ createGuestClaudeAuth: vi.fn() }));
vi.mock('../../../services/ModelProviderService', () => ({
  getModelProviderService: () => ({ getModelsForProvider: async() => catalog.models }),
}));
vi.mock('../../../database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: { get: async(_key: string, fallback: unknown) => fallback },
}));
vi.mock('../../../database/models/MeterableUsageModel', () => ({ MeterableUsageModel: {} }));
vi.mock('@pkg/main/cloud/byoUsageSync', () => ({ ByoUsageSync: {} }));
vi.mock('@pkg/main/firstRun/pendingCredentials', () => ({ getPendingCredential: () => undefined }));
vi.mock('../../../tools/models/shared', () => ({ getCliStatus: vi.fn() }));
vi.mock('@pkg/backend/providerCliUpdates', () => ({ getWorkerImageCliVersion: vi.fn() }));
vi.mock('@pkg/utils/firstRunTraceSink', () => ({ firstRunTrace: vi.fn() }));

import { CODEX_SAFE_DEFAULT_MODEL, CodexModelResolver } from '@pkg/agent/languagemodels/CodexModelResolver';
import { CodexService, createCodexService, getCodexService, resetCodexService } from '@pkg/agent/languagemodels/CodexService';
import { LLMRegistryImpl } from '@pkg/agent/languagemodels/index';

/** The `--model` value of both launch commands (VM argv and container argv). */
function launchedModels(service: CodexService): { vm: string | undefined; container: string | undefined } {
  const svc = service as any;
  const container: string[] = svc.buildProviderCommand({}).args;
  const vm: string = svc.buildSpawnArgs({ pidFile: '/tmp/qa-explicit-model.pid' }).at(-1);
  const vmMatch = /--model '([^']*)'/.exec(vm);
  const at = container.indexOf('--model');
  return { vm: vmMatch?.[1], container: at >= 0 ? container[at + 1] : undefined };
}

afterEach(() => resetCodexService());

describe('Codex always launches with an explicit --model', () => {
  it('the default singleton launches with the safe default model, not the CLI default', () => {
    // risk: every no-model Codex run fails with model_not_in_accessible_catalog
    expect(launchedModels(getCodexService())).toEqual({ vm: CODEX_SAFE_DEFAULT_MODEL, container: CODEX_SAFE_DEFAULT_MODEL });
  });

  it('the registry default path and an automatic catalog entry both launch with an explicit model', async() => {
    // risk: selectionMode 'automatic' clears the override and launches with no --model
    const registry = new LLMRegistryImpl();
    const automatic = await registry.getServiceByProvider('codex', 'codex');
    const noOverride = await registry.getServiceByProvider('codex');
    expect(automatic).toBeInstanceOf(CodexService);
    expect(launchedModels(automatic as CodexService)).toEqual({ vm: CODEX_SAFE_DEFAULT_MODEL, container: CODEX_SAFE_DEFAULT_MODEL });
    expect(launchedModels(noOverride as CodexService)).toEqual({ vm: CODEX_SAFE_DEFAULT_MODEL, container: CODEX_SAFE_DEFAULT_MODEL });
  });

  it('an explicit model selection is launched unchanged', async() => {
    // risk: the owner's chosen model is silently replaced by the default
    const registry = new LLMRegistryImpl();
    const pinned = await registry.getServiceByProvider('codex', 'gpt-6-luna');
    expect(launchedModels(pinned as CodexService)).toEqual({ vm: 'gpt-6-luna', container: 'gpt-6-luna' });
    expect(launchedModels(createCodexService('gpt-6.2-sol'))).toEqual({ vm: 'gpt-6.2-sol', container: 'gpt-6.2-sol' });
  });

  // Story: Jonathon can launch GPT-6.3 Astra through both supported Codex transports
  // Asked: 2026-12-14 · Source: Sulla chat and ACCEPTANCE A4/A7
  // Catches: a CLI argument change dropping or rewriting the requested model on VM or container launches
  it('passes GPT-6.3 Astra unchanged to VM and container Codex commands', () => {
    expect(launchedModels(createCodexService('gpt-6.3-astra'))).toEqual({ vm: 'gpt-6.3-astra', container: 'gpt-6.3-astra' });
  });

  it('logs the default once per service and never for an explicit model', () => {
    // risk: log spam on every turn, or a misleading default notice for a pinned run
    const lines: string[] = [];
    const resolver = new CodexModelResolver(CODEX_SAFE_DEFAULT_MODEL, line => lines.push(line));
    expect(resolver.resolve('gpt-6-luna')).toBe('gpt-6-luna');
    expect(lines).toEqual([]);
    expect(resolver.resolve('codex')).toBe(CODEX_SAFE_DEFAULT_MODEL);
    expect(resolver.resolve('')).toBe(CODEX_SAFE_DEFAULT_MODEL);
    expect(resolver.resolve(undefined)).toBe(CODEX_SAFE_DEFAULT_MODEL);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(CODEX_SAFE_DEFAULT_MODEL);
  });
});
