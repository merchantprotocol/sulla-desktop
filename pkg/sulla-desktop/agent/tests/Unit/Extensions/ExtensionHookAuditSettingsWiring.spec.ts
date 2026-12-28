// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story (A14 S5): the exported `extensionHooks` singleton is what agents call on every tool and
// model call. With an ungranted hook it must not rewrite the `extensionHookAuditEvents` settings row
// per call, while `onExtensionHookAudit` listeners still hear each call.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Stand-in for the settings table: records reads/writes of each property. */
class SettingsRowSpy {
  readonly values = new Map<string, unknown>();
  readonly writes: string[] = [];

  get = async(key: string, fallback: unknown) => this.values.has(key) ? structuredClone(this.values.get(key)) : fallback;
  set = async(key: string, value: unknown) => { this.writes.push(key); this.values.set(key, structuredClone(value)) };
}

const settings = vi.hoisted(() => ({ spy: null as unknown as { get: (k: string, f: unknown) => Promise<unknown>; set: (k: string, v: unknown) => Promise<void> } }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: (key: string, fallback: unknown) => settings.spy.get(key, fallback),
    set: (key: string, value: unknown) => settings.spy.set(key, value),
  },
}));

describe('extensionHooks singleton audit persistence (A14 S5)', () => {
  let spy: SettingsRowSpy;

  beforeEach(() => {
    spy = new SettingsRowSpy();
    settings.spy = spy;
    vi.useFakeTimers();
  });
  afterEach(() => { vi.useRealTimers() });

  it('rewrites the audit settings row once for a steady ungranted-hook stream and lists the kept event', async() => {
    // risk: A14 slow-query regression — settings writes per tool call while agents run
    const { extensionHooks, onExtensionHookAudit, listExtensionHookAuditEvents } = await import('../../../extensions/HookRegistry');
    const heard: unknown[] = [];
    const unsubscribe = onExtensionHookAudit(event => heard.push(event));
    const dispose = extensionHooks.register({ extensionId: 'function:a14-wiring', hook: 'after_tool_call', handler: () => undefined });
    try {
      for (let call = 0; call < 40; call++) {
        await extensionHooks.runAction('after_tool_call', { tool: 'exec' });
        await vi.advanceTimersByTimeAsync(250);
      }
      await vi.advanceTimersByTimeAsync(1_000);
      for (let i = 0; i < 5; i++) await Promise.resolve();

      expect(heard).toHaveLength(40);
      expect(spy.writes.filter(key => key === 'extensionHookAuditEvents')).toHaveLength(1);
      expect(await listExtensionHookAuditEvents()).toEqual([
        expect.objectContaining({ extensionId: 'function:a14-wiring', hook: 'after_tool_call', outcome: 'permission_denied' }),
      ]);
    } finally {
      dispose();
      unsubscribe();
    }
  });
});
