// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  findBySlug: vi.fn(),
  list: vi.fn(),
  materialize: vi.fn(),
  remove: vi.fn(),
  acquire: vi.fn(),
  browserInvocation: vi.fn(),
  historyInsert: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('@pkg/agent/database/models/MarketplaceArtifactModel', () => ({
  FunctionDefinitionModel: { findBySlug: fakes.findBySlug, list: fakes.list },
}));
vi.mock('@pkg/backend/onDemandServices', () => ({ acquireFunctionRuntime: fakes.acquire }));
vi.mock('../../tools/function/guestFunctionMaterialization', () => ({
  materializeStoredFunctionInGuest: fakes.materialize,
  removeGuestFunctionMaterialization: fakes.remove,
}));
vi.mock('../../services/FunctionBrowserInvocation', () => ({
  FunctionBrowserInvocation: class { constructor(...args: unknown[]) { fakes.browserInvocation(...args) } },
}));
vi.mock('../../services/FunctionBrowserCompositionRoot', () => ({ functionBrowserCompositionRoot: { capabilities: {} } }));
vi.mock('../../database/PostgresClient', () => ({ postgresClient: {} }));
vi.mock('../../app/Repositories/FunctionRunRepository', () => ({
  FunctionRunRepository: class { insert(...args: unknown[]) { return fakes.historyInsert(...args) } },
}));

import { runFunctionStructured } from '../../tools/function/function_run';
import { HookRegistry } from '../../extensions/HookRegistry';
import { reloadExtensionHooks } from '../../extensions/ExtensionLoader';

const storedFunction = {
  slug: 'synthetic-callback',
  manifest: { name: 'Synthetic callback', spec: { runtime: 'node', entrypoint: 'index.js' } },
  files: {},
};

function makeRuntimeResponse(url: unknown, body: unknown): Response {
  const address = String(url);
  if (address.endsWith('/load')) return new Response(JSON.stringify({ entrypoint: 'run', version: '1' }), { status: 200 });
  if (address.endsWith('/invoke')) return new Response(JSON.stringify(body), { status: 200 });
  return new Response('{}', { status: 200 });
}

beforeEach(() => {
  vi.clearAllMocks();
  fakes.findBySlug.mockResolvedValue(storedFunction);
  fakes.list.mockResolvedValue([]);
  fakes.materialize.mockResolvedValue({ guestDir: '/synthetic/function', runtimePath: '/runtime/synthetic-function' });
  fakes.remove.mockResolvedValue(undefined);
  fakes.acquire.mockResolvedValue(() => undefined);
  fakes.historyInsert.mockResolvedValue(undefined);
  fakes.fetch.mockImplementation(async(url: unknown) => makeRuntimeResponse(url, { outputs: { value: 'synthetic callback text' }, duration_ms: 1 }));
  vi.stubGlobal('fetch', fakes.fetch);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('hook-only structured function invocation', () => {
  // risk: privacy — unapproved input fields must fail before function lookup or runtime execution.
  it('rejects non-empty callback payloads with a fixed error and no side effects', async() => {
    const result = await runFunctionStructured({
      slug: storedFunction.slug,
      inputs: { hook: 'on_chat_message_committed', payload: { message: 'synthetic private text' } },
    }, { mode: 'extension-hook' });

    expect(result).toEqual({ successBoolean: false, responseString: 'Extension hook callback failed' });
    expect(fakes.findBySlug).not.toHaveBeenCalled();
    expect(fakes.fetch).not.toHaveBeenCalled();
    expect(fakes.historyInsert).not.toHaveBeenCalled();
  });

  // risk: privacy — successful callback text must remain transient, unlogged, and absent from function-run history.
  it('does not persist or log safe hook inputs/outputs while returning structured output to the dispatcher', async() => {
    const result = await runFunctionStructured({
      slug: storedFunction.slug,
      inputs: { hook: 'on_chat_message_committed', payload: {} },
    }, { mode: 'extension-hook' });
    const invokeCall = fakes.fetch.mock.calls.find(([url]) => String(url).endsWith('/invoke'));
    if (!invokeCall) throw new Error('Synthetic runtime did not receive an invocation');
    const requestInit = invokeCall[1];
    if (!requestInit || typeof requestInit.body !== 'string') throw new Error('Synthetic invocation body was unavailable');
    const invokedBody = JSON.parse(requestInit.body);
    const recordedText = JSON.stringify([
      fakes.historyInsert.mock.calls,
      vi.mocked(console.info).mock.calls,
      vi.mocked(console.warn).mock.calls,
    ]);

    expect(result).toMatchObject({ successBoolean: true, responseString: '', outputs: { value: 'synthetic callback text' } });
    expect(invokedBody.inputs).toEqual({ hook: 'on_chat_message_committed', payload: {} });
    expect(fakes.historyInsert).not.toHaveBeenCalled();
    expect(recordedText).not.toContain('synthetic callback text');
    expect(fakes.browserInvocation).not.toHaveBeenCalled();
  });

  // risk: credentials — safe callbacks requesting Vault integrations must fail closed before any integration lookup.
  it('refuses extension-hook functions that declare Vault integrations', async() => {
    fakes.findBySlug.mockResolvedValue({
      ...storedFunction,
      manifest: { name: 'Synthetic callback', spec: { runtime: 'node', entrypoint: 'index.js', integrations: [{ slug: 'synthetic' }] } },
    });

    const result = await runFunctionStructured({
      slug: storedFunction.slug,
      inputs: { hook: 'on_agent_job_terminal', payload: {} },
    }, { mode: 'extension-hook' });

    expect(result).toEqual({ successBoolean: false, responseString: 'Extension hook callback failed' });
    expect(fakes.fetch.mock.calls.filter(([url]) => String(url).endsWith('/invoke'))).toHaveLength(0);
    expect(fakes.historyInsert).not.toHaveBeenCalled();
    expect(fakes.browserInvocation).not.toHaveBeenCalled();
  });

  // risk: reliability/privacy — oversized callback output must be rejected before it can be parsed or retained.
  it('caps callback output and returns a fixed failure', async() => {
    fakes.fetch.mockImplementation(async(url: unknown) => {
      if (String(url).endsWith('/invoke')) return new Response(JSON.stringify({ outputs: { value: 'x'.repeat(20_000) } }), { status: 200 });
      return makeRuntimeResponse(url, {});
    });

    const result = await runFunctionStructured({
      slug: storedFunction.slug,
      inputs: { hook: 'workflow_input', payload: {} },
    }, { mode: 'extension-hook' });
    const recordedText = JSON.stringify([
      fakes.historyInsert.mock.calls,
      vi.mocked(console.info).mock.calls,
      vi.mocked(console.warn).mock.calls,
    ]);

    expect(result).toEqual({ successBoolean: false, responseString: 'Extension hook callback failed' });
    expect(fakes.historyInsert).not.toHaveBeenCalled();
    expect(recordedText).not.toContain('x'.repeat(20_000));
  });

  // risk: privacy — runtime exception text must not be surfaced or logged by the hook adapter.
  it('suppresses callback runtime error text', async() => {
    fakes.fetch.mockImplementation(async(url: unknown) => {
      if (String(url).endsWith('/invoke')) return new Response(JSON.stringify({ detail: 'private runtime failure' }), { status: 500 });
      return makeRuntimeResponse(url, {});
    });

    const result = await runFunctionStructured({
      slug: storedFunction.slug,
      inputs: { hook: 'workflow_input', payload: {} },
    }, { mode: 'extension-hook' });
    const recordedText = JSON.stringify([
      fakes.historyInsert.mock.calls,
      vi.mocked(console.info).mock.calls,
      vi.mocked(console.warn).mock.calls,
    ]);

    expect(result).toEqual({ successBoolean: false, responseString: 'Extension hook callback failed' });
    expect(fakes.historyInsert).not.toHaveBeenCalled();
    expect(recordedText).not.toContain('private runtime failure');
  });

  // risk: malformed runtime envelope/privacy — safe-mode load and invoke parsing failures must fail fixed and clean up.
  it.each([
    { endpoint: 'load', body: 'synthetic private load diagnostics' },
    { endpoint: 'load', body: 'null' },
    { endpoint: 'invoke', body: 'synthetic private invoke diagnostics' },
    { endpoint: 'invoke', body: 'null' },
  ])('rejects malformed $endpoint envelopes and performs payload-free cleanup', async({ endpoint, body }) => {
    fakes.fetch.mockImplementation(async(url: unknown) => {
      if (String(url).endsWith(`/${ endpoint }`)) return new Response(body, { status: 200 });
      return makeRuntimeResponse(url, {});
    });

    const result = await runFunctionStructured({
      slug: storedFunction.slug,
      inputs: { hook: 'on_chat_message_committed', payload: {} },
    }, { mode: 'extension-hook' });
    const recordedText = JSON.stringify([
      fakes.historyInsert.mock.calls,
      vi.mocked(console.info).mock.calls,
      vi.mocked(console.warn).mock.calls,
    ]);

    expect(result).toEqual({ successBoolean: false, responseString: 'Extension hook callback failed' });
    expect(fakes.fetch.mock.calls.some(([url]) => String(url).endsWith('/unload'))).toBe(true);
    expect(fakes.remove).toHaveBeenCalledWith('/synthetic/function');
    expect(fakes.historyInsert).not.toHaveBeenCalled();
    expect(recordedText).not.toContain('synthetic private');
  });

  // risk: resource cleanup/privacy — aborted and failed callback invocations still unload and remove materialized functions without reusing the aborted signal or logging diagnostics.
  it('performs independently bounded runtime cleanup after an aborted callback', async() => {
    const invocation = new AbortController();
    fakes.fetch.mockImplementation(async(url: unknown, init?: RequestInit) => {
      if (String(url).endsWith('/invoke')) {
        invocation.abort();
        throw new Error('synthetic private callback failure');
      }
      return makeRuntimeResponse(url, {});
    });

    const result = await runFunctionStructured({
      slug: storedFunction.slug,
      inputs: { hook: 'on_chat_message_committed', payload: {} },
    }, { mode: 'extension-hook', signal: invocation.signal });
    const unload = fakes.fetch.mock.calls.find(([url]) => String(url).endsWith('/unload'));
    const recordedText = JSON.stringify([
      fakes.historyInsert.mock.calls,
      vi.mocked(console.info).mock.calls,
      vi.mocked(console.warn).mock.calls,
    ]);

    expect(result).toEqual({ successBoolean: false, responseString: 'Extension hook callback failed' });
    expect(unload).toBeDefined();
    expect(unload?.[1]?.signal).not.toBe(invocation.signal);
    expect(unload?.[1]?.signal?.aborted).toBe(false);
    expect(fakes.remove).toHaveBeenCalledWith('/synthetic/function');
    expect(fakes.historyInsert).not.toHaveBeenCalled();
    expect(recordedText).not.toContain('synthetic private callback failure');
  });

  // risk: compatibility/privacy — the real loader adapter must carry only an isolated host-schema projection through structured function execution.
  it('dispatches synthetic actions and filters through the real loader and structured callback path', async() => {
    const functions = [
      {
        ...storedFunction,
        slug: 'synthetic-action',
        manifest: {
          name: 'Synthetic action',
          // Same extension+hook with conflicting options remains one callback; declaration order selects its options.
          hooks: [
            { name: 'on_chat_message_committed', priority: 1, timeoutMs: 100 },
            { name: 'on_chat_message_committed', priority: 50, timeoutMs: 4_000 },
          ],
          spec: { runtime: 'node', entrypoint: 'index.js' },
        },
      },
      {
        ...storedFunction,
        slug: 'synthetic-filter',
        manifest: {
          name: 'Synthetic filter',
          hooks: [{ name: 'workflow_input' }],
          spec: { runtime: 'node', entrypoint: 'index.js' },
        },
      },
    ];
    fakes.findBySlug.mockImplementation(async(slug: string) => functions.find(fn => fn.slug === slug) ?? null);
    const invocations: Array<{ hook: string; payload: Record<string, unknown> }> = [];
    fakes.fetch.mockImplementation(async(url: unknown, init?: RequestInit) => {
      if (!String(url).endsWith('/invoke')) return makeRuntimeResponse(url, {});
      const body = JSON.parse(String(init?.body)) as { inputs: { hook: string; payload: Record<string, unknown> } };
      invocations.push(body.inputs);
      const value = body.inputs.hook === 'workflow_input'
        ? { hostId: 'extension-forged-host', label: 'normalized' }
        : { eventId: 'extension-forged-event' };
      return new Response(JSON.stringify({ outputs: { value }, duration_ms: 1 }), { status: 200 });
    });
    const registry = new HookRegistry({
      safeGranted: async() => true,
      safeEnabled: async() => true,
      safeSchemas: {
        on_chat_message_committed: { type: 'object', fields: { eventId: { type: 'string', maxLength: 40 } } },
        workflow_input: {
          type: 'object',
          fields: {
            hostId: { type: 'string', maxLength: 40 },
            label: { type: 'string', maxLength: 12, mutable: true },
          },
        },
      },
    });

    await reloadExtensionHooks({
      registry,
      listEnabledFunctions: async() => functions as any,
    });
    await registry.runAction('on_chat_message_committed', { eventId: 'synthetic-event' } as any);
    const filtered = await registry.runFilter('workflow_input', { hostId: 'host-owned-1', label: 'original' } as any);
    const logged = JSON.stringify([
      fakes.historyInsert.mock.calls,
      vi.mocked(console.info).mock.calls,
      vi.mocked(console.warn).mock.calls,
    ]);

    expect(invocations).toEqual([
      { hook: 'on_chat_message_committed', payload: { eventId: 'synthetic-event' } },
      { hook: 'workflow_input', payload: { hostId: 'host-owned-1', label: 'original' } },
    ]);
    expect(filtered).toEqual({ value: { hostId: 'host-owned-1', label: 'normalized' } });
    expect(fakes.historyInsert).not.toHaveBeenCalled();
    expect(logged).not.toContain('synthetic-event');
    expect(logged).not.toContain('original');
    expect(fakes.browserInvocation).not.toHaveBeenCalled();
  });
});
