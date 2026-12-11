// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../Support/TestHomeEnv';

const f = vi.hoisted(() => ({
  run: vi.fn(async(command: string, _args: string[] = [], _options: any = {}) => {
    if (command.includes('agy') && command.includes('--version')) return { exitCode: 0, stdout: 'agy 1.0', stderr: '' };
    if (command.includes('agy') && command.includes('--help')) return { exitCode: 0, stdout: '--input-format --output-format', stderr: '' };
    if (command.includes('agy') && command.includes('models')) return { exitCode: 0, stdout: 'gemini-4-neon\tGemini 4 Neon', stderr: '' };
    if (command.includes('codex --version')) return { exitCode: 0, stdout: 'codex 1.0', stderr: '' };
    if (command.includes('opencode models')) return { exitCode: 0, stdout: 'anthropic/opus', stderr: '' };
    if (command.includes('cursor-agent --list-models')) return { exitCode: 0, stdout: 'gpt-6-luna', stderr: '' };
    return { exitCode: 0, stdout: '[]', stderr: '' };
  }),
  resolve: vi.fn(async() => ({ kind: 'oauth-capability', accountId: 'synthetic-account', oauthToken: 'synthetic-test-token', lease: 'synthetic-lease' })),
}));

vi.mock('../../../tools/util/CommandRunner', async(importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/util/CommandRunner')>();
  return { ...actual, runCommand: f.run };
});
vi.mock('../../../languagemodels/credentials/ClaudeCredentialResolver', () => ({ claudeCredentialResolver: { resolve: f.resolve } }));
vi.mock('../../../languagemodels/guestClaudeBridge', () => ({ releaseLease: vi.fn() }));

import { withAgentContainerRuntime } from '../../../services/AgentContainerRuntimeRegistry';
import { getCliStatus, clearAntigravityStatus } from '../../../tools/models/shared';
import { commandExecutionTarget } from '../../../tools/util/CommandRunner';
import { AntigravityModelCatalog } from '../../../languagemodels/AntigravityModelCatalog';
import { fetchClaudeCliModels } from '../../../languagemodels/claudeCliModelDiscovery';
import { clearCursorModelCatalogCache, listCursorModels } from '../../../languagemodels/cursorModelCatalog';
import { clearOpenCodeModelCatalogCache, listOpenCodeModels } from '../../../languagemodels/openCodeModelCatalog';

const binding = {
  podId: 'agent-pod', subject: 'test-agent', orgId: 'test-org', agentId: 'agent-1', jobId: 'job-1', taskIndex: 0,
  deviceId: 'test-device', workspacePath: '/workspace/test-agent',
};

describe('desktop-owned CLI status and model catalogs', () => {
  beforeEach(() => {
    f.run.mockClear(); f.resolve.mockClear();
    clearAntigravityStatus(); clearOpenCodeModelCatalogCache(); clearCursorModelCatalogCache();
  });

  it('executes provider status and catalog probes in the VM while a worker container is active', async() => {
    await withAgentContainerRuntime(binding, async() => {
      expect(await getCliStatus('antigravity')).toMatchObject({ installed: true, authenticated: true });
      expect(await getCliStatus('codex')).toMatchObject({ installed: true });
      expect(await new AntigravityModelCatalog().list()).toEqual([{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }]);
      expect(await listOpenCodeModels()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'anthropic/opus' })]));
      expect(await listCursorModels()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'gpt-6-luna' })]));

      expect(f.run).toHaveBeenCalled();
      for (const [, , options] of f.run.mock.calls) {
        expect(options).toMatchObject({ runInGuest: true, target: 'vm' });
        expect(commandExecutionTarget(true, options.runInGuest, options.target)).toBe('vm');
      }
    });
  });

  it('keeps Claude catalog discovery out of the active agent container and explicitly targets the VM otherwise', async() => {
    await withAgentContainerRuntime(binding, async() => {
      expect(await fetchClaudeCliModels()).toBeNull();
      expect(f.run).not.toHaveBeenCalled();
    });

    await fetchClaudeCliModels();
    const options = f.run.mock.calls.at(-1)?.[2];
    expect(options).toMatchObject({ runInGuest: true, target: 'vm' });
    expect(commandExecutionTarget(false, options?.runInGuest, options?.target)).toBe('vm');
  });
});
