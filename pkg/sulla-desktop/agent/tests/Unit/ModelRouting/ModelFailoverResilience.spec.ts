// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentNode } from '../../../nodes/AgentNode';
import { routingRetryDelays } from '../../../nodes/BaseNode';
import { CandidateIncompatible } from '../../../languagemodels/failures';
import { ModelRouter, modelRouter, type ModelCandidate } from '../../../languagemodels/modelRouter';
import { InfrastructureFailure } from '../../../languagemodels/providerRecovery';
import { SullaSettingsModel } from '../../../database/models/SullaSettingsModel';

const providerMocks = vi.hoisted(() => ({
  services: new Map<string, any>(),
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), send: vi.fn(), sendSync: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));
vi.mock('../../../languagemodels', async(importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getServiceByProvider: vi.fn(async(provider: string) => {
      const svc = providerMocks.services.get(provider);
      if (!svc) throw new Error(`Missing test service for provider ${ provider }`);
      return svc;
    }),
  };
});

interface ScriptedResult {
  content: string;
  metadata: { tokens_used: number; time_spent: number; model: string };
}

class FakeProvider {
  calls = 0;

  constructor(
    readonly providerId: string,
    readonly model: string,
    private readonly handler: (attempt: number) => Promise<ScriptedResult>,
  ) {}

  getModel(): string { return this.model; }
  getProviderId(): string { return this.providerId; }
  getProviderName(): string { return this.providerId; }
  getEffort(): undefined { return undefined; }
  getContextWindow(): number { return 128_000; }
  getAccountId(): undefined { return undefined; }

  async chatStream(): Promise<ScriptedResult> {
    return this.handler(++this.calls);
  }
}

class TestChatController {
  private mode = 'text';
  setMode(mode: string): void { this.mode = mode; }
  getMode(): string { return this.mode; }
  buildContext(): Record<string, never> { return {}; }
  reset(): void {}
  processChunk(token: string): string { return token; }
  processComplete(): void {}
  processNonVoiceSpeak(): void {}
  flushStream(): string { return ''; }
}

class FailoverProbeNode extends AgentNode {
  readonly controller = new TestChatController();

  constructor(
    private readonly primary: FakeProvider,
    private readonly candidates: ModelCandidate[],
  ) {
    super();
  }

  protected async resolveLoopProvider(): Promise<any> {
    (this as any).routingCandidates = this.candidates;
    this.llm = this.primary as any;
    return this.primary as any;
  }

  protected getChatController(): any { return this.controller; }
  protected isWebSocketConnected(): boolean { return true; }
  protected connectWebSocket(): boolean { return true; }
  protected async dispatchToWebSocket(): Promise<boolean> { return true; }
  protected async logConversationMessage(): Promise<void> {}
  protected async persistModelDecision(): Promise<void> {}
  protected recordModelStatus(): void {}
  protected dispatchTokenInfoToAgentPersona(): void {}

  async invokeTurn(metadataOverrides: Record<string, unknown> = {}) {
    const state: any = {
      messages: [{ role: 'user', content: 'Review this range' }],
      metadata: {
        threadId:  'failover-test-thread',
        wsChannel: 'sulla-desktop',
        ...metadataOverrides,
      },
    };
    return (this as any).normalizedChat(state, 'fixture system prompt', { disableTools: true });
  }
}

describe('Model failover resilience (P0)', () => {
  const originalDelays = { ...routingRetryDelays };

  beforeEach(async() => {
    providerMocks.services.clear();
    routingRetryDelays.firstMs = 1;
    routingRetryDelays.laterMs = 1;
    vi.spyOn(SullaSettingsModel, 'get').mockImplementation(async(_key, fallback) => fallback);
    vi.spyOn(SullaSettingsModel, 'set').mockResolvedValue(undefined as any);
    await modelRouter.clear('grok');
    await modelRouter.clear('antigravity');
    await modelRouter.clear('claude-code');
  });

  afterEach(() => {
    routingRetryDelays.firstMs = originalDelays.firstMs;
    routingRetryDelays.laterMs = originalDelays.laterMs;
    vi.restoreAllMocks();
  });

  it('advances past Antigravity input-limit failure when Antigravity is primary without marking it unhealthy', async() => {
    const antigravity = new FakeProvider('antigravity', 'gemini-4-hydrogen', async() => {
      throw new CandidateIncompatible(
        'antigravity',
        'input_limit',
        'Google Antigravity cannot send this turn within its input limit. Shorten the latest message or start a new chat with less context.',
      );
    });
    const claude = new FakeProvider('claude-code', 'claude-haiku-4-5', async() => ({
      content:  'Handled by Claude fallback',
      metadata: { tokens_used: 12, time_spent: 5, model: 'claude-haiku-4-5' },
    }));
    providerMocks.services.set('antigravity', antigravity);
    providerMocks.services.set('claude-code', claude);

    const node = new FailoverProbeNode(antigravity, [
      { provider: 'antigravity', model: 'gemini-4-hydrogen' },
      { provider: 'claude-code', model: 'claude-haiku-4-5' },
    ]);

    const reply = await node.invokeTurn();
    expect(reply.content).toBe('Handled by Claude fallback');
    expect(antigravity.calls).toBe(1);
    expect(claude.calls).toBe(1);
    expect(await modelRouter.isUnavailable('antigravity')).toBe(false);
  });

  it('advances from Grok quota exhaustion through Antigravity input-limit to Candidate #3', async() => {
    const grok = new FakeProvider('grok', 'grok-4.7', async() => {
      throw new Error(
        'HTTP 429: {"code":"subscription:free-usage-exhausted","error":"You\'ve used all the included free usage for model grok-4.7 for now. tokens (actual/limit): 620131/600000"}',
      );
    });
    const antigravity = new FakeProvider('antigravity', 'gemini-4-hydrogen', async() => {
      throw new CandidateIncompatible(
        'antigravity',
        'input_limit',
        'Google Antigravity cannot send this turn within its input limit. Shorten the latest message or start a new chat with less context.',
      );
    });
    const claude = new FakeProvider('claude-code', 'claude-haiku-4-5', async() => ({
      content:  'Handled by Candidate #3',
      metadata: { tokens_used: 20, time_spent: 5, model: 'claude-haiku-4-5' },
    }));
    providerMocks.services.set('grok', grok);
    providerMocks.services.set('antigravity', antigravity);
    providerMocks.services.set('claude-code', claude);

    const node = new FailoverProbeNode(grok, [
      { provider: 'grok', model: 'grok-4.7' },
      { provider: 'antigravity', model: 'gemini-4-hydrogen' },
      { provider: 'claude-code', model: 'claude-haiku-4-5' },
    ]);

    const reply = await node.invokeTurn();
    expect(reply.content).toBe('Handled by Candidate #3');
    expect(grok.calls).toBe(1); // QuotaExceeded: 0 wasted primary retries
    expect(antigravity.calls).toBe(1); // CandidateIncompatible: 0 retries, advances immediately
    expect(claude.calls).toBe(1);
    expect(await modelRouter.isUnavailable('grok')).toBe(true);
    expect(await modelRouter.isUnavailable('antigravity')).toBe(false);
  });

  it('preserves the user-facing input-limit error when every configured candidate rejects for size', async() => {
    const agyMsg = 'Google Antigravity cannot send this turn within its input limit. Shorten the latest message or start a new chat with less context.';
    const antigravity = new FakeProvider('antigravity', 'gemini-4-hydrogen', async() => {
      throw new CandidateIncompatible('antigravity', 'input_limit', agyMsg);
    });
    providerMocks.services.set('antigravity', antigravity);

    const node = new FailoverProbeNode(antigravity, [
      { provider: 'antigravity', model: 'gemini-4-hydrogen' },
    ]);

    await expect(node.invokeTurn()).rejects.toThrow('Shorten the latest message or start a new chat with less context.');
    expect(antigravity.calls).toBe(1);
  });

  it('still aborts immediately on unsafeToFallback and true InfrastructureFailure', async() => {
    const primaryUnsafe = new FakeProvider('grok', 'grok-4.7', async() => {
      throw Object.assign(new Error('HTTP 429: Too many requests'), { unsafeToFallback: true });
    });
    const backup = new FakeProvider('claude-code', 'claude-haiku-4-5', async() => ({
      content:  'Must never run',
      metadata: { tokens_used: 1, time_spent: 1, model: 'claude-haiku-4-5' },
    }));
    providerMocks.services.set('grok', primaryUnsafe);
    providerMocks.services.set('claude-code', backup);

    const unsafeNode = new FailoverProbeNode(primaryUnsafe, [
      { provider: 'grok', model: 'grok-4.7' },
      { provider: 'claude-code', model: 'claude-haiku-4-5' },
    ]);
    await expect(unsafeNode.invokeTurn()).rejects.toThrow('Too many requests');
    expect(backup.calls).toBe(0);

    const primaryInfra = new FakeProvider('antigravity', 'gemini-4-hydrogen', async() => {
      throw new InfrastructureFailure('Subconscious writer CLI execution requires an isolated non-root container; VM guest fallback is forbidden.');
    });
    const infraNode = new FailoverProbeNode(primaryInfra, [
      { provider: 'antigravity', model: 'gemini-4-hydrogen' },
      { provider: 'claude-code', model: 'claude-haiku-4-5' },
    ]);
    await expect(infraNode.invokeTurn()).rejects.toThrow('isolated non-root container');
    expect(backup.calls).toBe(0);
  });

  it('sends background subconscious turns straight to fallback on rate_limit without primary retries', async() => {
    const grok = new FakeProvider('grok', 'grok-4.7', async() => {
      throw new Error(
        'HTTP 429: {"code":"resource-exhausted","error":"Too many requests. Requests per Minute (actual/limit): 22/21."}',
      );
    });
    const claude = new FakeProvider('claude-code', 'claude-haiku-4-5', async() => ({
      content:  'Background fallback succeeded immediately',
      metadata: { tokens_used: 10, time_spent: 2, model: 'claude-haiku-4-5' },
    }));
    providerMocks.services.set('grok', grok);
    providerMocks.services.set('claude-code', claude);

    const node = new FailoverProbeNode(grok, [
      { provider: 'grok', model: 'grok-4.7' },
      { provider: 'claude-code', model: 'claude-haiku-4-5' },
    ]);

    const reply = await node.invokeTurn({ modelSlot: 'subconscious', silent: true });
    expect(reply.content).toBe('Background fallback succeeded immediately');
    expect(grok.calls).toBe(1); // Skipped the 2 same-provider RPM retries
    expect(claude.calls).toBe(1);
  });

  it('keeps primary rate_limit retries for silent turns outside the subconscious slot', async() => {
    const seenAttempts: number[] = [];
    const grok = new FakeProvider('grok', 'grok-4.7', async(attempt) => {
      seenAttempts.push(attempt);
      if (attempt < 3) {
        throw new Error(
          'HTTP 429: {"code":"resource-exhausted","error":"Too many requests. Requests per Minute (actual/limit): 22/21."}',
        );
      }
      return {
        content:  'Recovered on primary retry',
        metadata: { tokens_used: 10, time_spent: 2, model: 'grok-4.7' },
      };
    });
    const claude = new FakeProvider('claude-code', 'claude-haiku-4-5', async() => ({
      content:  'Should not fall back while primary still has retries',
      metadata: { tokens_used: 10, time_spent: 2, model: 'claude-haiku-4-5' },
    }));
    providerMocks.services.set('grok', grok);
    providerMocks.services.set('claude-code', claude);

    const node = new FailoverProbeNode(grok, [
      { provider: 'grok', model: 'grok-4.7' },
      { provider: 'claude-code', model: 'claude-haiku-4-5' },
    ]);

    const reply = await node.invokeTurn({ silent: true });
    expect(reply.content).toBe('Recovered on primary retry');
    expect(seenAttempts).toEqual([1, 2, 3]);
    expect(grok.calls).toBe(3); // Initial + 2 retries
    expect(claude.calls).toBe(0);
  });

  it('clears stale provider backoff when ModelProviderService signals an account change', async() => {
    let onChangeListener: (() => void) | null = null;
    const router = new ModelRouter(() => ({
      onChange: (listener: () => void) => {
        onChangeListener = listener;
        return () => { onChangeListener = null };
      },
      getAvailableProviders: async() => [{ id: 'grok', connected: true, selectable: true, accessMethod: 'oauth' }],
      getModelsForProvider:  async() => [{ id: 'grok-4.7', name: 'grok-4.7' }],
    }));

    // Trigger listener attachment via live provider read.
    await (router as any).liveProviders();
    expect(onChangeListener).not.toBeNull();

    await router.markFailure('grok', new Error('HTTP 429: {"code":"subscription:free-usage-exhausted"}'));
    expect(await router.isUnavailable('grok')).toBe(true);

    // Simulating user connecting a fresh account clears stale cooldowns.
    onChangeListener!();
    expect(await router.isUnavailable('grok')).toBe(false);
  });
});
