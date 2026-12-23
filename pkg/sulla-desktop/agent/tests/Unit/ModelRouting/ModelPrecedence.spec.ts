// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  antigravityAvailable: true,
  resolve: vi.fn(async(_target: string, choice: any) => {
    if (choice.provider === 'antigravity' && !f.antigravityAvailable) {
      throw new Error('Provider antigravity is not connected for the selected account');
    }
    return {
      candidates: [{ provider: choice.provider ?? 'claude-code', model: choice.model ?? 'claude-opus-5-5' }],
      service: { getModel: () => choice.model ?? 'claude-opus-5-5', getProviderName: () => choice.provider ?? 'claude-code' },
    };
  }),
}));

vi.mock('../../../languagemodels', () => ({
  modelRouteService: { resolve: f.resolve },
  getPrimaryService: vi.fn(),
  getSubconsciousService: vi.fn(),
}));
vi.mock('../../../services/AgentDefinitionService', () => ({
  agentDefinitionService: { findBySlug: async(slug: string) => ({ model_choice: slug === 'jonathon-heartbeat'
    ? { mode: 'pin', provider: 'antigravity', model: 'gemini-4-neon' }
    : { mode: 'pin', provider: 'codex', model: 'gpt-6.2-sol' } }) },
}));

import { resolveLaunchModelPrecedence } from '../../../languagemodels/modelPrecedence';
import { TurnProviderResolver } from '../../../nodes/TurnProviderResolver';
import { ThreadModelOverridePolicy } from '../../../services/ThreadModelOverridePolicy';
import { antigravityToolProtocol } from '../../../languagemodels/antigravityToolProtocol';

const mapping = {
  version: 1 as const, slug: 'worker', agentId: 'worker-id', revision: 1, selected: 0,
  candidates: [{ provider: 'codex', model: 'gpt-6.2-sol' }],
};

describe('launch model precedence', () => {
  it('uses a provider/model override ahead of a saved worker mapping', () => {
    // risk: an owner-selected model silently runs the saved worker mapping instead
    const decision = resolveLaunchModelPrecedence({
      override: { provider: 'claude-code', model: 'claude-opus-5-5' },
      workerModelRoute: mapping,
    });
    expect(decision).toMatchObject({ step: 'override', requested: { provider: 'claude-code', model: 'claude-opus-5-5' }, choice: { mode: 'pin', provider: 'claude-code', model: 'claude-opus-5-5' } });
    expect(decision.workerModelRoute).toBeUndefined();
  });

  it.each([
    { provider: 'claude-code' },
    { model: 'o3' },
  ])('rejects incomplete or unrecognized overrides instead of falling through: %o', override => {
    // risk: unavailable exact choice silently becomes the thread or worker model
    expect(() => resolveLaunchModelPrecedence({ override })).toThrow('Requested model');
  });

  it('records that mapping precedence ignores an effort-only request', () => {
    // risk: the job claims to have honored an effort that routing discarded
    expect(resolveLaunchModelPrecedence({ override: { effort: 'max' }, workerModelRoute: mapping })).toMatchObject({
      step: 'agent-mapping', reason: expect.stringContaining('effort was ignored'),
    });
  });

  it('uses the agent pin without an override and otherwise defers to the category', () => {
    // risk: agent programming loses to a global/thread default
    expect(resolveLaunchModelPrecedence({ agentChoice: { mode: 'pin', provider: 'codex', model: 'gpt-6.2-sol' } }))
      .toMatchObject({ step: 'agent-pin', requested: { provider: 'codex', model: 'gpt-6.2-sol' } });
    expect(resolveLaunchModelPrecedence({ agentChoice: { mode: 'class', class: 'coding' } }))
      .toMatchObject({ step: 'category', requested: null });
  });

  it('uses an explicit pick on the next delegated turn instead of the saved agent mapping', async() => {
    // risk: a delegated worker's saved mapping masks the human's explicit chat model selection
    const policy = new ThreadModelOverridePolicy();
    const selection = policy.parse({ providerId: 'claude-code', modelId: 'claude-opus-5-5' });
    const agent = policy.apply({ provider: 'codex', model: 'gpt-6.2-sol' }, selection);
    const state: any = {
      metadata: {
        threadId: 'delegated-thread', agentId: 'worker', delegatedJobId: 'job',
        modelSlot: 'primary', workerModelChatOverride: true,
        workerModelRoute: { version: 1, selected: 0, connections: { codex: 'saved' }, candidates: [{ provider: 'codex', model: 'gpt-6.2-sol' }] },
        agent,
      },
      messages: [{ role: 'user', content: 'next turn' }],
    };

    await new TurnProviderResolver().resolve(state);

    expect(f.resolve).toHaveBeenCalledWith('agents', { mode: 'pin', provider: 'claude-code', model: 'claude-opus-5-5' });
  });

  // Story: Jonathon's assigned Heartbeat agent may pin Antigravity/gemini-4-neon and retains the full non-interactive tool runtime.
  // Asked: 2026-12-23 · Source: Jonathon's first Epic A use, A2-AG
  // Catches: treating Heartbeat as a provider pin (which rejects Antigravity), falling back to Kestrel, or stripping CLI/MCP tools from the wake.
  it('routes an assigned Heartbeat agent through Antigravity and auto-allows the same container tools as chat', async() => {
    const state: any = {
      metadata: {
        threadId: 'heartbeat-run', wsChannel: 'heartbeat', isHeartbeat: true,
        agentId: 'jonathon-heartbeat',
        heartbeatRun: {
          assignedAgentId: 'jonathon-heartbeat', ranAsAgentId: 'jonathon-heartbeat', fellBack: false,
          modelChoice: { mode: 'pin', provider: 'antigravity', model: 'gemini-4-neon' },
        },
      },
      messages: [{ role: 'user', content: 'wake' }],
    };

    const routed = await new TurnProviderResolver().resolve(state);
    expect(routed.candidates[0]).toMatchObject({ provider: 'antigravity', model: 'gemini-4-neon' });
    expect(routed.provider).toMatchObject({ getModel: expect.any(Function), getProviderName: expect.any(Function) });
    expect(state.metadata.heartbeatRun).toMatchObject({
      assignedAgentId: 'jonathon-heartbeat', ranAsAgentId: 'jonathon-heartbeat', fellBack: false,
      modelChoice: { provider: 'antigravity', model: 'gemini-4-neon' },
    });

    const permissionOutcomes = (channel: 'heartbeat' | 'chat') => {
      const sent: any[] = [];
      const protocol = antigravityToolProtocol({
        model: 'gemini-4-neon',
        mcpSession: { url: 'http://127.0.0.1:1/mcp', header: 'synthetic' },
        containerRuntime: { mcpUrl: 'http://127.0.0.1:2/mcp', workspaceRoot: `/workspace/${ channel }` },
        allowNativeContainerTools: true,
      } as any, 'synthetic prompt', message => sent.push(message), () => {});
      protocol.start();
      protocol.receive({ id: 1, result: { agentCapabilities: { mcpCapabilities: { http: true } } } });
      protocol.receive({ id: 2, result: { sessionId: `${ channel }-session` } });
      protocol.receive({ id: 10, result: {} });
      for (const [id, toolCall] of [
        [21, { name: 'run_command', toolCallId: `${ channel }-native`, rawInput: { command: 'true' } }],
        [22, { name: 'call_mcp_tool', toolCallId: `${ channel }-mcp`, rawInput: { ServerName: 'sulla-native' } }],
      ] as const) protocol.receive({ method: 'session/request_permission', id, params: {
        sessionId: `${ channel }-session`, toolCall, options: [{ kind: 'allow_once', optionId: `allow-${ id }` }],
      } });
      return sent.filter(message => message.result?.outcome?.outcome === 'selected')
        .map(message => message.result.outcome.optionId);
    };

    expect(permissionOutcomes('heartbeat')).toEqual(['allow-21', 'allow-22']);
    expect(permissionOutcomes('heartbeat')).toEqual(permissionOutcomes('chat'));
  });

  // Story: An unavailable provider on the assigned Heartbeat agent falls back explicitly instead of silently changing models.
  // Asked: 2026-12-23 · Source: Jonathon's binding A2-AG follow-up
  // Catches: a disconnected Antigravity pin throwing the wake away or substituting another model without provenance.
  it('records an explicit Heartbeat fallback when the assigned Antigravity provider is unavailable', async() => {
    const state: any = {
      metadata: {
        threadId: 'heartbeat-provider-down', wsChannel: 'heartbeat', isHeartbeat: true,
        agentId: 'jonathon-heartbeat',
        heartbeatRun: {
          assignedAgentId: 'jonathon-heartbeat', ranAsAgentId: 'jonathon-heartbeat', fellBack: false,
          modelChoice: { mode: 'pin', provider: 'antigravity', model: 'gemini-4-neon' },
        },
      },
      messages: [{ role: 'user', content: 'wake' }],
    };
    f.antigravityAvailable = false;
    try {
      await new TurnProviderResolver().resolve(state);
    } finally {
      f.antigravityAvailable = true;
    }

    expect(state.metadata.heartbeatRun).toMatchObject({
      assignedAgentId: 'jonathon-heartbeat', ranAsAgentId: 'heartbeat', fellBack: true,
      fallbackReason: 'assigned_model_unavailable',
    });
    expect(state.metadata.heartbeatRun.modelChoice).not.toMatchObject({ provider: expect.any(String), model: expect.any(String) });
  });
});
