// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';

import * as fs from 'fs';
import * as path from 'path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import builtinAgentDefinitions from '../../../builtinAgents/builtin-agents.json';
import { CodexService } from '../../../languagemodels/CodexService';
import { CodexSystemInstructionComposer } from '../../../languagemodels/CodexSystemInstructionComposer';
import { getProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../languagemodels/ProviderExecutionTransport', () => ({
  getProviderExecutionTransport: vi.fn(), requireBrokeredContainerAuth: () => ({}), requireContainerToolConfig: () => ({}),
}));

const builtinAgents = Array.isArray(builtinAgentDefinitions)
  ? builtinAgentDefinitions
  : Object.values((builtinAgentDefinitions as any).agents ?? builtinAgentDefinitions);
const codingManager = builtinAgents.find((agent: any) => agent.slug === 'coding-manager');

afterEach(() => vi.restoreAllMocks());

describe('Codex system prompt placement', () => {
  it('keeps a spawned agent prompt in system instructions and out of the first user input', async() => {
    // risk: duplicate manager instructions inflate Codex context and trigger rate limits
    const agentPrompt = codingManager.prompt.trim();

    const state = { metadata: { agentId: 'coding-manager', threadId: 'b5-prompt-placement' }, messages: [] } as any;
    const messages = [
      { role: 'system', content: agentPrompt },
      { role: 'user', content: 'Run the assigned task.' },
    ] as any;
    const sharedAgents = fs.readFileSync(path.join(process.cwd(), 'resources/codex/AGENTS.md'), 'utf8').trim();
    const service = new CodexService(undefined, undefined, undefined, undefined, undefined,
      new CodexSystemInstructionComposer(path.join(process.cwd(), 'resources/codex/AGENTS.md'))) as any;
    const systemInstructions = service.composeSystemInstructions(messages);
    const { prefix } = await service.buildUserMessageContextPrefix(state, {
      convId: 'b5-prompt-placement',
      isNewSession: true,
    });
    const transcript = service.serializeFullTranscript(messages);
    const firstUserInput = `${ prefix }\n\n${ transcript }`;

    expect(systemInstructions).toContain(agentPrompt);
    expect(systemInstructions).toContain(sharedAgents);
    expect(firstUserInput).not.toContain(agentPrompt);
    expect(firstUserInput).not.toContain(sharedAgents);
  });

  it('fails closed before allocating execution resources when shared guidance is missing', async() => {
    // risk: permissions/privacy — fail before credentials, attachments, or a tool lease can outlive the rejected run.
    const transportFactory = vi.mocked(getProviderExecutionTransport);
    transportFactory.mockClear();
    const service = new CodexService(undefined, undefined, undefined, undefined, undefined,
      new CodexSystemInstructionComposer('/synthetic/missing-AGENTS.md', () => '')) as any;

    await expect(service.runCodex([
      { role: 'system', content: 'SYNTHETIC_ROLE_INSTRUCTIONS' },
      { role: 'user', content: 'SYNTHETIC_USER_REQUEST' },
    ], {}, {})).rejects.toThrow('Shared Codex AGENTS.md instructions are unavailable');
    expect(transportFactory).not.toHaveBeenCalled();
  });

  it('preserves an unauthorized role boundary and native delegation pins', () => {
    // risk: permissions — shared guidance must not erase role-level limits or enable native child agents.
    const noDelegation = 'SYNTHETIC_ROLE_BOUNDARY: this role is not authorized to delegate.';
    const service = new CodexService(undefined, undefined, undefined, undefined, undefined,
      new CodexSystemInstructionComposer(path.join(process.cwd(), 'resources/codex/AGENTS.md'))) as any;
    const instructions = service.composeSystemInstructions([
      { role: 'system', content: noDelegation },
      { role: 'user', content: 'SYNTHETIC_USER_REQUEST' },
    ] as any);
    const vmArgs = service.buildSpawnArgs({ pidFile: '/tmp/sulla-codex-role-boundary.pid' }).join(' ');
    const containerArgs = service.buildProviderCommand({}).args.join(' ');

    expect(instructions).toContain(noDelegation);
    expect(instructions).not.toContain('SYNTHETIC_USER_REQUEST');
    for (const args of [vmArgs, containerArgs]) {
      expect(args).toContain('features.multi_agent=false');
      expect(args).toContain('features.multi_agent_v2=false');
    }
  });
});
