// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
  default: { app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false } },
  safeStorage: {},
}));
vi.mock('../../../services/AgentContainerRuntimeRegistry', () => ({ currentAgentContainerRuntime: () => undefined }));
vi.mock('../../../languagemodels/ProviderExecutionTransport', () => ({
  getProviderExecutionTransport: vi.fn(),
  requireBrokeredContainerAuth: () => ({}),
  requireContainerToolConfig: () => ({}),
}));
vi.mock('@pkg/backend/guestClis', () => ({ ensureGuestCli: vi.fn(async() => {}) }));
vi.mock('../../../languagemodels/codexExecutionAuth', () => ({ resolveCodexExecutionAuth: vi.fn() }));
vi.mock('../../../languagemodels/providerSessionStore', () => ({
  providerSessionStore: { get: vi.fn(async() => undefined), set: vi.fn(), delete: vi.fn(async() => {}) },
}));
vi.mock('../../../tools/agents/workerMessaging', () => ({
  prepareWorkerTurnPrompt: (_state: unknown, prompt: string) => ({ prompt, acknowledge: async() => undefined }),
}));

import { vaultHealthMonitor } from '../../../../vault-broker/vaultHealth';
import { CliFaultError, UnsafeCliRecoveryError } from '../../../languagemodels/cliFaultRecovery';
import { ClaudeCodeService } from '../../../languagemodels/ClaudeCodeService';
import { CodexService } from '../../../languagemodels/CodexService';
import { getProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';
import { resolveCodexExecutionAuth } from '../../../languagemodels/codexExecutionAuth';

const providerCases = [
  { name: 'Claude', podId: 'sulla-guest-claude-review', create: () => new ClaudeCodeService(), method: 'runClaude' },
  { name: 'Codex', podId: 'sulla-guest-codex-review', create: () => new CodexService(), method: 'runCodex' },
] as const;

afterEach(() => {
  vaultHealthMonitor.recordSuccess('sulla-guest-claude-review');
  vaultHealthMonitor.recordSuccess('sulla-guest-codex-review');
  vi.doUnmock('@pkg/vault-broker');
  vi.restoreAllMocks();
});

describe.each(providerCases)('$name buffered CLI recovery', ({ create, method, podId }) => {
  it.each([
    ['tool start', 'onToolStarted', { toolUseId: 'tool-1', toolName: 'Bash' }],
    ['tool completion', 'onToolEvent', { toolUseId: 'tool-1', toolName: 'Bash', result: 'done' }],
  ] as const)('does not replay after a %s event', async(_label, callbackName, event) => {
    const service = create() as any;
    let attempts = 0;
    vi.spyOn(service, method).mockImplementation(async(_messages: unknown, callbacks: any) => {
      attempts++;
      callbacks[callbackName]?.(event);
      throw new CliFaultError('process_exit', 'synthetic CLI failure after tool work');
    });

    const error = await service.sendRawRequest([], {}).catch((error: unknown) => error);

    expect(attempts).toBe(1);
    expect(error).toBeInstanceOf(UnsafeCliRecoveryError);
    expect(error).toMatchObject({ unsafeToFallback: true });
  });

  it('uses the guest lease pod id resolved inside the attempt for vault recovery', async() => {
    const service = create() as any;
    const status = vi.fn(async() => ({ unlocked: true }));
    vi.doMock('@pkg/vault-broker', () => ({
      configuredVaultBrokerProvider: { requireConfiguredCredentialBroker: () => ({ status }) },
    }));
    let fileWrites = 0;
    const filesWrite = vi.fn(async() => {
      fileWrites++;
      if (fileWrites === 1) throw new CliFaultError('process_exit', 'synthetic first guest CLI failure');
      throw new Error('synthetic second attempt reached');
    });
    vi.mocked(getProviderExecutionTransport).mockReturnValue({
      runtime: 'guest',
      context: vi.fn(async() => ({ runtime: 'guest' })),
      files: { write: filesWrite },
      spawn: vi.fn(),
    } as any);

    if (method === 'runClaude') {
      let authCalls = 0;
      vi.spyOn(service, 'getSession').mockResolvedValue(undefined);
      vi.spyOn(service, 'buildUserMessageContextPrefix').mockResolvedValue('');
      vi.spyOn(service, 'resolveClaudeCreds').mockImplementation(async() => {
        if (++authCalls === 1) vaultHealthMonitor.record('unreachable', podId, Date.now());
        return {
          oauthToken: 'opaque-test-capability', apiKey: '', baseUrl: 'http://127.0.0.1',
          lease: { podId, revoke: vi.fn(), close: vi.fn(async() => {}) } as any,
        };
      });

      const error = await service.sendRawRequest([{ role: 'user', content: 'synthetic request' }], { disableCliRecovery: true })
        .catch((error: unknown) => error);

      expect(error).toMatchObject({ message: 'synthetic second attempt reached' });
      expect(authCalls).toBe(2);
    } else {
      let authCalls = 0;
      vi.spyOn(service, 'buildUserMessageContextPrefix').mockResolvedValue({ prefix: '', stableHash: '' });
      vi.mocked(resolveCodexExecutionAuth).mockImplementation(async() => {
        if (++authCalls === 1) vaultHealthMonitor.record('unreachable', podId, Date.now());
        return {
          kind: 'container-broker-lease', environment: {}, codexConfigOverrides: [], podId, dispose: vi.fn(),
        };
      });

      const error = await service.sendRawRequest([
        { role: 'system', content: 'synthetic system instructions' },
        { role: 'user', content: 'synthetic request' },
      ], {})
        .catch((error: unknown) => error);

      expect(error).toMatchObject({ message: 'synthetic second attempt reached' });
      expect(authCalls).toBe(2);
    }

    expect(filesWrite).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenCalledOnce();
  });
});
