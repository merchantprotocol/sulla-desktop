// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HookRegistry,
  setExtensionHookGrant,
} from '../../../extensions/HookRegistry';
import type { ExtensionHookPayloadSchemas, ExtensionHookPayloads, HookPayloadSchemaNode, HookRegistryOptions } from '../../../extensions/HookRegistry';
import { validateExtensionContract } from '../../../extensions/manifest';

const actionSchema = {
  type: 'object',
  fields: { eventId: { type: 'string', maxLength: 40 } },
} satisfies ExtensionHookPayloadSchemas['on_chat_message_committed'];

const filterSchema = {
  type: 'object',
  fields: {
    hostId: { type: 'string', maxLength: 40 },
    label: { type: 'string', maxLength: 12, mutable: true },
  },
} satisfies ExtensionHookPayloadSchemas['workflow_input'];

const shortFilterSchema = {
  type: 'object',
  fields: {
    hostId: { type: 'string', maxLength: 40 },
    label: { type: 'string', maxLength: 4, mutable: true },
  },
} satisfies ExtensionHookPayloadSchemas['workflow_input'];

function configuredHooks(overrides: Partial<HookRegistryOptions> = {}): HookRegistry {
  return new HookRegistry({
    granted: async() => true,
    safeGranted: async() => true,
    safeEnabled: async() => true,
    safeSchemas: {
      on_chat_message_committed: actionSchema,
      workflow_input: filterSchema,
    },
    ...overrides,
  });
}

function actionPayload(eventId: string): ExtensionHookPayloads['on_chat_message_committed'] {
  // Synthetic test-only field; production DTOs intentionally remain empty until an owner approves it.
  return { eventId } as unknown as ExtensionHookPayloads['on_chat_message_committed'];
}

function filterPayload(hostId: string, label: string): ExtensionHookPayloads['workflow_input'] {
  // Synthetic test-only fields; production DTOs intentionally remain empty until an owner approves them.
  return { hostId, label } as unknown as ExtensionHookPayloads['workflow_input'];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done });
  return { promise, resolve };
}

beforeEach(() => vi.spyOn(console, 'info').mockImplementation(() => undefined));
afterEach(() => vi.restoreAllMocks());

describe('additive extension callback contract', () => {
  // risk: privacy — unapproved fields must not enter a production callback or its audit.
  it('keeps new hooks default-deny when no payload schema is approved', async() => {
    const audit = vi.fn();
    const handler = vi.fn();
    const hooks = new HookRegistry({ granted: async() => true, safeEnabled: async() => true, audit });
    hooks.register({ extensionId: 'function:fixture', hook: 'on_chat_message_committed', handler });

    await hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));

    expect(handler).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ hook: 'on_chat_message_committed', outcome: 'schema_denied' }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain('synthetic-event');
  });

  // risk: ordering and side effects — each granted action runs once in deterministic order and cannot replace host state.
  it('runs actions by priority and stable registration order, ignores returns, and supplies frozen isolated projections', async() => {
    const hooks = configuredHooks();
    const original = { eventId: 'synthetic-event' };
    const order: string[] = [];
    const projections: unknown[] = [];
    const add = (extensionId: string, priority: number | undefined, result: unknown) => hooks.register({
      extensionId,
      hook: 'on_chat_message_committed',
      ...(priority === undefined ? {} : { priority }),
      handler: async(payload) => {
        order.push(extensionId);
        projections.push(payload);
        expect(Object.isFrozen(payload)).toBe(true);
        return result;
      },
    });
    add('priority-20', 20, { value: { eventId: 'not-a-replacement' } });
    add('tie-first', 10, { denied: true, reason: 'ignored by action' });
    add('default-10', undefined, { value: { eventId: 'ignored by action' } });
    add('priority-2', 2, 'ignored');
    add('tie-last', 10, { allow: false });

    const result = await hooks.runAction('on_chat_message_committed', original as unknown as ExtensionHookPayloads['on_chat_message_committed']);

    expect(result).toBeUndefined();
    expect(order).toEqual(['priority-2', 'tie-first', 'default-10', 'tie-last', 'priority-20']);
    expect(original).toEqual({ eventId: 'synthetic-event' });
    expect(new Set(projections).size).toBe(order.length);
  });

  // risk: duplicate delivery — repeated exact declarations must not execute the function twice.
  it('deduplicates exact declarations and uses reference-counted idempotent removal', async() => {
    const hooks = configuredHooks();
    const first = vi.fn();
    const duplicate = vi.fn();
    const disposeFirst = hooks.register({ extensionId: 'function:duplicate', hook: 'on_chat_message_committed', handler: first });
    const disposeDuplicate = hooks.register({ extensionId: 'function:duplicate', hook: 'on_chat_message_committed', handler: duplicate });

    await hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));
    disposeFirst();
    disposeFirst();
    await hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));
    disposeDuplicate();
    disposeDuplicate();
    await hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));

    expect(first).toHaveBeenCalledTimes(2);
    expect(duplicate).not.toHaveBeenCalled();
  });

  // risk: duplicate delivery — conflicting manifest options for one extension+hook must still produce one callback.
  it('collapses conflicting safe declaration options by keeping the first declaration deterministically', async() => {
    const hooks = configuredHooks();
    const order: string[] = [];
    const first = vi.fn(async() => { order.push('first') });
    const conflicting = vi.fn(async() => { order.push('conflicting') });
    const nextPriority = vi.fn(async() => { order.push('next-priority') });
    hooks.register({ extensionId: 'function:conflict', hook: 'on_chat_message_committed', priority: 1, timeoutMs: 100, handler: first });
    hooks.register({ extensionId: 'function:conflict', hook: 'on_chat_message_committed', priority: 50, timeoutMs: 4_000, handler: conflicting });
    hooks.register({ extensionId: 'function:next', hook: 'on_chat_message_committed', priority: 2, handler: nextPriority });

    await hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));

    expect(order).toEqual(['first', 'next-priority']);
    expect(first).toHaveBeenCalledTimes(1);
    expect(conflicting).not.toHaveBeenCalled();
  });

  // risk: v1 compatibility — duplicate legacy callback registrations retain their historical independent delivery.
  it('does not collapse legacy v1 registrations while deduplicating safe hooks', async() => {
    const hooks = configuredHooks();
    const first = vi.fn();
    const second = vi.fn();
    hooks.register({ extensionId: 'function:legacy', hook: 'after_tool_call', priority: 1, handler: first });
    hooks.register({ extensionId: 'function:legacy', hook: 'after_tool_call', priority: 20, timeoutMs: 50, handler: second });

    await hooks.runAction('after_tool_call', { tool: 'synthetic' });

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  // risk: stale callback — clear/reload and a prior disposer must not resurrect or remove the replacement registration.
  it('keeps old disposers harmless across clear and atomic replacement', async() => {
    const hooks = configuredHooks();
    const stale = vi.fn();
    const current = vi.fn();
    const disposeStale = hooks.register({ extensionId: 'function:stale', hook: 'on_chat_message_committed', handler: stale });
    hooks.replaceAll([{ extensionId: 'function:current', hook: 'on_chat_message_committed', handler: current }]);
    disposeStale();

    await hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));
    hooks.clear();
    disposeStale();
    await hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));

    expect(stale).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledTimes(1);
  });

  // risk: permissions — revoking one hook grant during a dispatch must stop later callbacks.
  it('rechecks the exact hook grant before each callback', async() => {
    let granted = true;
    const second = vi.fn();
    const hooks = configuredHooks({
      safeGranted: async() => granted,
      safeEnabled: async() => true,
    });
    hooks.register({
      extensionId: 'function:first', hook: 'on_chat_message_committed', priority: 1,
      handler: async() => { granted = false },
    });
    hooks.register({ extensionId: 'function:second', hook: 'on_chat_message_committed', priority: 2, handler: second });

    await hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));

    expect(second).not.toHaveBeenCalled();
  });

  // risk: permissions — a grant revoked while an async enabled/grant check is pending cannot start stale code.
  it('invalidates a pending authorization check when the exact grant changes', async() => {
    let resolveEnabled!: (enabled: boolean) => void;
    const enabledPending = new Promise<boolean>(resolve => { resolveEnabled = resolve });
    const handler = vi.fn();
    const hooks = configuredHooks({ safeEnabled: async() => enabledPending });
    hooks.register({ extensionId: 'function:pending', hook: 'on_chat_message_committed', handler });

    const dispatch = hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));
    await Promise.resolve();
    hooks.invalidateAuthorization('function:pending', 'on_chat_message_committed');
    resolveEnabled(true);
    await dispatch;

    expect(handler).not.toHaveBeenCalled();
  });

  // risk: authorization race — no stale grant check or filter result can run past a durable revoke write.
  it('fails closed throughout durable revocation and discards a late filter result from an old grant read', async() => {
    const grantRead = deferred<boolean>();
    const writeGate = deferred<void>();
    const writeStarted = deferred<void>();
    let persistedGrants: Record<string, Record<string, boolean>> = { 'function:window': { workflow_input: true } };
    const handler = vi.fn(async() => ({ value: filterPayload('forged-host', 'replacement') }));
    const safeGranted = vi.fn(() => grantRead.promise);
    const hooks = configuredHooks({ safeGranted });
    hooks.register({ extensionId: 'function:window', hook: 'workflow_input', handler });

    const revoke = setExtensionHookGrant('function:window', 'workflow_input', false, {
      registry: hooks,
      readGrants: async() => persistedGrants,
      writeGrants: async(next) => {
        writeStarted.resolve();
        await writeGate.promise;
        persistedGrants = next;
      },
    });
    await writeStarted.promise;

    const revokedDispatch = hooks.runFilter('workflow_input', filterPayload('host-window', 'original'));
    writeGate.resolve();
    await revoke;
    grantRead.resolve(true);
    const result = await revokedDispatch;

    expect(persistedGrants['function:window'].workflow_input).toBe(false);
    expect(result).toEqual({ value: filterPayload('host-window', 'original') });
    expect(safeGranted).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  // risk: stale callback — replacing a registry while authorization awaits must not invoke an old declaration.
  it('does not invoke a registration replaced during an async enabled check', async() => {
    let resolveEnabled!: (enabled: boolean) => void;
    const enabledPending = new Promise<boolean>(resolve => { resolveEnabled = resolve });
    const stale = vi.fn();
    const current = vi.fn();
    const hooks = configuredHooks({ safeEnabled: async(extensionId) => extensionId === 'function:stale' ? enabledPending : true });
    hooks.register({ extensionId: 'function:stale', hook: 'on_chat_message_committed', handler: stale });

    const dispatch = hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));
    await Promise.resolve();
    hooks.replaceAll([{ extensionId: 'function:current', hook: 'on_chat_message_committed', handler: current }]);
    resolveEnabled(true);
    await dispatch;

    expect(stale).not.toHaveBeenCalled();
    expect(current).not.toHaveBeenCalled();
  });

  // risk: permissions — disabling an extension during a dispatch must stop later callbacks.
  it('rechecks enabled state before each callback', async() => {
    let enabled = true;
    const second = vi.fn();
    const hooks = configuredHooks({
      safeGranted: async() => true,
      safeEnabled: async() => enabled,
    });
    hooks.register({
      extensionId: 'function:first', hook: 'on_chat_message_committed', priority: 1,
      handler: async() => { enabled = false },
    });
    hooks.register({ extensionId: 'function:second', hook: 'on_chat_message_committed', priority: 2, handler: second });

    await hooks.runAction('on_chat_message_committed', actionPayload('synthetic-event'));

    expect(second).not.toHaveBeenCalled();
  });

  // risk: data integrity — filters only replace explicitly, preserve host-owned IDs, and chain prior valid values.
  it('chains validated filter values while keeping host-owned fields immutable and ignoring legacy deny fields', async() => {
    const hooks = configuredHooks();
    const seen: Array<{ hostId: string; label: string }> = [];
    hooks.register({ extensionId: 'function:normalizer', hook: 'workflow_input', priority: 1, handler: async(payload: any) => {
      expect(Object.isFrozen(payload)).toBe(true);
      seen.push({ ...payload });
      return { value: { hostId: 'extension-forged-id', label: 'normalized' } };
    } });
    hooks.register({ extensionId: 'function:non-authorizer', hook: 'workflow_input', priority: 2, handler: async(payload: any) => {
      seen.push({ ...payload });
      return { denied: true, allow: false, reason: 'must not deny a safe filter' };
    } });
    hooks.register({ extensionId: 'function:finalizer', hook: 'workflow_input', priority: 3, handler: async(payload: any) => {
      seen.push({ ...payload });
      return { value: { hostId: 'another-forged-id', label: 'final' } };
    } });

    const result = await hooks.runFilter('workflow_input', filterPayload('host-1', 'original'));

    expect(seen).toEqual([
      { hostId: 'host-1', label: 'original' },
      { hostId: 'host-1', label: 'normalized' },
      { hostId: 'host-1', label: 'normalized' },
    ]);
    expect(result).toEqual({ value: { hostId: 'host-1', label: 'final' } });
    expect(result).not.toHaveProperty('denied');
  });

  // risk: data integrity — an empty callback result must not replace the consumer's value with a projection.
  it('preserves the original consumer value when a safe filter is a no-op', async() => {
    const hooks = configuredHooks();
    const original = filterPayload('host-1', 'original');
    const noOp = vi.fn(async() => ({}));
    hooks.register({ extensionId: 'function:no-op', hook: 'workflow_input', handler: noOp });

    const result = await hooks.runFilter('workflow_input', original);

    expect(noOp).toHaveBeenCalledTimes(1);
    expect(result.value).toBe(original);
    expect(result.value).toEqual({ hostId: 'host-1', label: 'original' });
  });

  // risk: data integrity/privacy — a malformed result decoder must preserve the prior valid value and not block later callbacks or leak error text.
  it('continues after a callback result decode failure with the last valid value', async() => {
    const audit = vi.fn();
    const hooks = configuredHooks({ audit });
    const decodeFailure = Object.defineProperty({}, 'value', {
      enumerable: true,
      get: () => { throw new Error('synthetic result decode failure') },
    });
    const afterDecodeFailure = vi.fn(async(payload: any) => ({ value: { hostId: payload.hostId, label: 'recovered' } }));
    hooks.register({ extensionId: 'function:first-valid', hook: 'workflow_input', priority: 1, handler: async() => ({ value: { hostId: 'host-1', label: 'last-valid' } }) });
    hooks.register({ extensionId: 'function:bad-decode', hook: 'workflow_input', priority: 2, handler: async() => decodeFailure });
    hooks.register({ extensionId: 'function:after-decode-failure', hook: 'workflow_input', priority: 3, handler: afterDecodeFailure });

    const result = await hooks.runFilter('workflow_input', filterPayload('host-1', 'original'));
    const auditText = JSON.stringify(audit.mock.calls);
    const consoleText = JSON.stringify(vi.mocked(console.info).mock.calls);

    expect(result).toEqual({ value: { hostId: 'host-1', label: 'recovered' } });
    expect(afterDecodeFailure).toHaveBeenCalledTimes(1);
    expect(afterDecodeFailure).toHaveBeenCalledWith({ hostId: 'host-1', label: 'last-valid' }, expect.any(AbortSignal), expect.any(Object));
    expect(audit.mock.calls.map(([event]) => event.outcome)).toEqual(['ok', 'ok', 'invalid_result', 'ok']);
    expect(auditText).not.toContain('synthetic result decode failure');
    expect(consoleText).not.toContain('synthetic result decode failure');
  });

  // risk: data integrity — oversized or malformed replacements must not erase the last valid filter result.
  it('preserves the previous value after oversized/invalid replacements and continues the chain', async() => {
    const audit = vi.fn();
    const hooks = configuredHooks({
      audit,
      safeSchemas: { on_chat_message_committed: actionSchema, workflow_input: shortFilterSchema },
    });
    const afterInvalid = vi.fn(async() => ({ value: { hostId: 'forged', label: 'ok' } }));
    hooks.register({ extensionId: 'function:valid-first', hook: 'workflow_input', priority: 1, handler: async() => ({ value: { hostId: 'host-1', label: 'pass' } }) });
    hooks.register({ extensionId: 'function:oversized', hook: 'workflow_input', priority: 2, handler: async() => ({ value: { hostId: 'host-1', label: 'too-long' } }) });
    hooks.register({ extensionId: 'function:invalid', hook: 'workflow_input', priority: 3, handler: async() => ({ value: { hostId: 'host-1', label: 'ok', extra: 'not allowlisted' } }) });
    hooks.register({ extensionId: 'function:after-invalid', hook: 'workflow_input', priority: 4, handler: afterInvalid });

    const result = await hooks.runFilter('workflow_input', filterPayload('host-1', 'safe'));

    expect(result).toEqual({ value: { hostId: 'host-1', label: 'ok' } });
    expect(afterInvalid).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls.filter(([event]) => event.outcome === 'invalid_result')).toHaveLength(2);
  });

  // risk: data integrity — invalid nested output cannot overwrite immutable host ownership or the last valid filter value.
  it('preserves nested immutable fields and the previous value after an oversized result', async() => {
    const schema = {
      type: 'object',
      fields: {
        context: {
          type: 'object', mutable: true,
          fields: {
            ownerId: { type: 'string' },
            label: { type: 'string', maxLength: 8, mutable: true },
          },
        },
      },
    } satisfies ExtensionHookPayloadSchemas['workflow_input'];
    const hooks = configuredHooks({ safeSchemas: { workflow_input: schema } });
    const lastObserver = vi.fn(async(payload: any) => ({ value: { context: { ownerId: 'forged-again', label: 'final' } } }));
    hooks.register({ extensionId: 'function:first', hook: 'workflow_input', priority: 1, handler: async() => ({ value: { context: { ownerId: 'host-owner', label: 'valid' } } }) });
    hooks.register({ extensionId: 'function:oversized', hook: 'workflow_input', priority: 2, handler: async() => ({ value: { context: { ownerId: 'forged-owner', label: 'this is oversized' } } }) });
    hooks.register({ extensionId: 'function:observer', hook: 'workflow_input', priority: 3, handler: lastObserver });

    const result = await hooks.runFilter('workflow_input', { context: { ownerId: 'host-owner', label: 'initial' } } as unknown as ExtensionHookPayloads['workflow_input']);

    expect(lastObserver).toHaveBeenCalledWith({ context: { ownerId: 'host-owner', label: 'valid' } }, expect.any(AbortSignal), expect.any(Object));
    expect(result).toEqual({ value: { context: { ownerId: 'host-owner', label: 'final' } } });
  });

  // risk: stale result — removal during an async filter callback must discard its completion.
  it('does not apply a filter completion after its registration is removed', async() => {
    let finish!: (value: unknown) => void;
    let markStarted!: () => void;
    const pending = new Promise<unknown>(resolve => { finish = resolve });
    const started = new Promise<void>(resolve => { markStarted = resolve });
    const hooks = configuredHooks();
    const dispose = hooks.register({ extensionId: 'function:pending-filter', hook: 'workflow_input', handler: async() => { markStarted(); return pending } });

    const filtering = hooks.runFilter('workflow_input', filterPayload('host-1', 'initial'));
    await started;
    dispose();
    finish({ value: { hostId: 'host-1', label: 'stale-result' } });

    expect(await filtering).toEqual({ value: { hostId: 'host-1', label: 'initial' } });
  });

  // risk: resource exhaustion — unapproved deep or oversized payloads must be rejected before a callback runs.
  it('bounds schema depth and serialized payload size', async() => {
    const deepHandler = vi.fn();
    let deepSchema: HookPayloadSchemaNode = { type: 'string' };
    let deepValue: unknown = 'leaf';
    for (let depth = 0; depth < 9; depth++) {
      deepSchema = { type: 'object', fields: { next: deepSchema } };
      deepValue = { next: deepValue };
    }
    const deepHooks = configuredHooks({
      safeSchemas: { on_chat_message_committed: { type: 'object', fields: { root: deepSchema } }, workflow_input: filterSchema },
    });
    deepHooks.register({ extensionId: 'function:deep', hook: 'on_chat_message_committed', handler: deepHandler });
    await deepHooks.runAction('on_chat_message_committed', { root: deepValue } as unknown as ExtensionHookPayloads['on_chat_message_committed']);

    const sizeHandler = vi.fn();
    const sizeHooks = configuredHooks({
      safeSchemas: { on_chat_message_committed: { type: 'object', fields: { label: { type: 'string', maxLength: 100 } }, maxBytes: 12 }, workflow_input: filterSchema },
    });
    sizeHooks.register({ extensionId: 'function:large', hook: 'on_chat_message_committed', handler: sizeHandler });
    await sizeHooks.runAction('on_chat_message_committed', { label: 'this is too large' } as unknown as ExtensionHookPayloads['on_chat_message_committed']);

    expect(deepHandler).not.toHaveBeenCalled();
    expect(sizeHandler).not.toHaveBeenCalled();
  });

  // risk: reliability/privacy — exceptions and timeouts preserve the prior value and never enter audit details.
  it('continues after errors and timeouts without persisting callback text or thrown strings', async() => {
    const audit = vi.fn();
    const hooks = configuredHooks({ audit });
    hooks.register({ extensionId: 'function:throws', hook: 'workflow_input', handler: async() => { throw new Error('private callback text') } });
    hooks.register({ extensionId: 'function:times-out', hook: 'workflow_input', timeoutMs: 1, handler: async() => new Promise(() => undefined) });
    hooks.register({ extensionId: 'function:recovery', hook: 'workflow_input', handler: async() => ({ value: { hostId: 'host-1', label: 'recovered' } }) });

    const result = await hooks.runFilter('workflow_input', filterPayload('host-1', 'original'));
    const auditText = JSON.stringify(audit.mock.calls);
    const consoleText = JSON.stringify(vi.mocked(console.info).mock.calls);

    expect(result).toEqual({ value: { hostId: 'host-1', label: 'recovered' } });
    expect(audit.mock.calls.map(([event]) => event.outcome)).toEqual(['error', 'timeout', 'ok']);
    expect(auditText).not.toContain('private callback text');
    expect(consoleText).not.toContain('private callback text');
    expect(audit.mock.calls.every(([event]) => event.detail === undefined)).toBe(true);
  });

  // risk: cross-event isolation — concurrent filters cannot share or mutate one another's payload object.
  it('keeps concurrent projections isolated', async() => {
    const hooks = configuredHooks();
    const projections: object[] = [];
    hooks.register({ extensionId: 'function:concurrent', hook: 'workflow_input', handler: async(payload: any) => {
      projections.push(payload);
      await Promise.resolve();
      return { value: { hostId: payload.hostId, label: `${ payload.label }-done` } };
    } });
    const left = { hostId: 'left-host', label: 'left' };
    const right = { hostId: 'right-host', label: 'right' };

    const results = await Promise.all([
      hooks.runFilter('workflow_input', left as unknown as ExtensionHookPayloads['workflow_input']),
      hooks.runFilter('workflow_input', right as unknown as ExtensionHookPayloads['workflow_input']),
    ]);

    expect(results).toEqual([
      { value: { hostId: 'left-host', label: 'left-done' } },
      { value: { hostId: 'right-host', label: 'right-done' } },
    ]);
    expect(projections).toHaveLength(2);
    expect(projections[0]).not.toBe(projections[1]);
    expect(Object.isFrozen(projections[0])).toBe(true);
    expect(left).toEqual({ hostId: 'left-host', label: 'left' });
    expect(right).toEqual({ hostId: 'right-host', label: 'right' });
  });

  // risk: compatibility — legacy HookDecision deny and empty-result pass-through must remain unchanged.
  it('preserves the legacy v1 filter contract and denial envelope', async() => {
    const hooks = new HookRegistry({ granted: async() => true });
    hooks.register({ extensionId: 'empty-extension', hook: 'before_tool_call', handler: async() => ({}) });
    hooks.register({ extensionId: 'denying-extension', hook: 'before_tool_call', handler: async() => ({ denied: true, reason: 'legacy deny' }) });
    const payload = { toolName: 'files/search', args: { query: 'synthetic' }, toolRunId: 'run-1' };

    expect(await hooks.runFilter('before_tool_call', payload)).toEqual({ value: payload, denied: true, reason: 'legacy deny' });
  });

  // risk: compatibility — legacy action return values are still ignored.
  it('keeps legacy action returns from changing host behavior', async() => {
    const hooks = new HookRegistry({ granted: async() => true });
    const handler = vi.fn(async() => ({ denied: true, allow: false, value: { changed: true } }));
    hooks.register({ extensionId: 'legacy-action', hook: 'on_user_message', handler });

    expect(await hooks.runAction('on_user_message', { message: 'synthetic' })).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  // risk: manifest validation — new names are recognized, but prototype properties are not hooks.
  it('validates additive hook names without accepting inherited object keys', () => {
    const issues = validateExtensionContract({
      sullaApi: '^1.0.0',
      hooks: ['on_chat_message_committed', 'workflow_input', 'before_tool_call', 'toString'],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('toString');
  });
});
