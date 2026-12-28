// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: workflow tool steps mint capabilities for the tool's real category, and a scope never widens (W4)
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W4 + Opus plan review must-fix 5 · PR #4681
// Catches: bare tool names defaulting to meta/* (403 "Bearer capability does not match"), colliding tools
//          (browser_wait) refused even when qualified, and a meta/* or cross-category scope reaching vault/notify.

import { describe, expect, it } from 'vitest';

import { CanonicalToolTargetResolver, ToolTargetResolutionError } from './CanonicalToolTargetResolver.js';
import { CapabilityTokenError, issueCapabilityToken, scopeAllows, verifyCapabilityToken } from './capabilityToken.js';
import { TOOL_CATALOG_INDEX } from './toolCatalogIndex.generated.js';

const resolver = new CanonicalToolTargetResolver();

describe('CanonicalToolTargetResolver', () => {
  it.each([
    ['notify_user', undefined, 'notify/notify_user', 'bare'],
    ['notify/notify_user', undefined, 'notify/notify_user', 'category'],
    ['meta/notify_user', undefined, 'notify/notify_user', 'bare'],
    ['desktop/notify_user', undefined, 'notify/notify_user', 'bare'],
    ['notifications/notify_user', undefined, 'notify/notify_user', 'category_alias'],
    ['agents/spawn_agent', undefined, 'meta/spawn_agent', 'folder_alias'],
    ['spawn_agent', undefined, 'meta/spawn_agent', 'bare'],
    ['workflow/execute_workflow', undefined, 'meta/execute_workflow', 'folder_alias'],
    ['episodic/episodic_recall', undefined, 'memory/episodic_recall', 'folder_alias'],
    ['integrations/vault_read_secrets', undefined, 'vault/vault_read_secrets', 'folder_alias'],
    ['meta/write_file', undefined, 'observation/write_file', 'folder_alias'],
    ['vault/request', undefined, 'vault/vault_request', 'category'],
    ['docker/ps', undefined, 'docker/docker_ps', 'category'],
    ['docker_ps', undefined, 'docker/docker_ps', 'bare'],
    ['browser/browser_wait', undefined, 'browser/wait', 'category'],
    ['browser/wait', undefined, 'browser/wait', 'category'],
    ['browser_wait', undefined, 'browser/wait', 'registry_key'],
    ['desktop/screenshot', undefined, 'desktop/screenshot', 'category'],
    ['wait', 'browser', 'browser/wait', 'hint'],
  ])('resolves %s (hint %s) to %s via %s', (input, hint, scope, path) => {
    // risk: permissions — the minted scope must equal what Desktop verifies.
    const resolution = resolver.tryResolve(input, hint);
    if (!resolution.ok) throw resolution.error;

    expect(resolution.target.scope).toBe(scope);
    expect(resolution.target.path).toBe(path);
  });

  it('reports canonical-ness and the registry key of colliding tools', () => {
    // risk: permissions
    const canonical = resolver.tryResolve('notify/notify_user');
    const bare = resolver.tryResolve('notify_user');
    const colliding = resolver.tryResolve('browser/browser_wait');

    expect(canonical.ok && canonical.canonical).toBe(true);
    expect(bare.ok && bare.canonical).toBe(false);
    expect(colliding.ok && colliding.target).toMatchObject({ category: 'browser', tool: 'wait', registryKey: 'browser_wait' });
  });

  it('lists the other owners of an ambiguous bare name', () => {
    // risk: data accuracy — the editor/validator warns instead of guessing silently.
    const wait = resolver.tryResolve('wait');
    if (!wait.ok) throw wait.error;
    expect(wait.target.scope).toBe('agents/wait');
    expect([...wait.ambiguous].sort()).toEqual(['browser/wait', 'desktop/wait']);
  });

  it('refuses a qualified name whose bare name is not unique, with suggestions', () => {
    // risk: permissions — github/wait must not silently pick some other category's wait.
    const result = resolver.tryResolve('github/wait');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('unknown_tool');
    expect([...result.error.suggestions].sort()).toEqual(['agents/wait', 'browser/wait', 'desktop/wait']);
  });

  it.each([['nope_tool', 'unknown_tool'], ['a/b/c', 'invalid_tool_name'], ['', 'invalid_tool_name'], [' ', 'invalid_tool_name']])(
    'rejects %j with %s', (input, code) => {
      // risk: permissions
      const result = resolver.tryResolve(input);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(code);
    },
  );

  it('throws ToolTargetResolutionError from resolve()', () => {
    // risk: permissions
    expect(() => resolver.resolve('nope_tool')).toThrow(ToolTargetResolutionError);
  });

  it('resolves only from an injected catalog', () => {
    // risk: data accuracy — the constructor dependency is honoured.
    const custom = new CanonicalToolTargetResolver([{ category: 'acme', name: 'ping', registryKey: 'ping', folder: 'acme' }]);
    expect(custom.resolve('ping').scope).toBe('acme/ping');
    expect(custom.tryResolve('notify_user').ok).toBe(false);
  });

  it('round-trips every catalog entry and its scope verifies (drift guard)', () => {
    // risk: permissions — a generated-catalog drift would 403 a real workflow tool.
    const failures = TOOL_CATALOG_INDEX.flatMap(entry => {
      return [`${ entry.category }/${ entry.name }`, `${ entry.category }/${ entry.registryKey }`].flatMap(input => {
        const resolution = resolver.tryResolve(input);
        if (!resolution.ok) return [`${ input }: ${ resolution.error.code }`];
        const { target } = resolution;
        if (target.category !== entry.category || target.tool !== entry.name) return [`${ input } → ${ target.scope }`];
        return scopeAllows([target.scope], entry.category, entry.name) ? [] : [`${ input }: scope refused`];
      });
    });

    expect(failures).toEqual([]);
  });
});

describe('scopeAllows — no cross-category widening', () => {
  it.each([
    [['meta/notify_user'], 'notify', 'notify_user', false],
    [['meta/vault_read_secrets'], 'vault', 'vault_read_secrets', false],
    [['meta/*'], 'vault', 'vault_list', false],
    [['meta/*'], 'notify', 'notify_user', false],
    [['agents/wait'], 'browser', 'wait', false],
    [['meta/browser_wait'], 'browser', 'wait', false],
    [['desktop/desktop_wait'], 'browser', 'wait', false],
    [['browser/browser_wait'], 'browser', 'wait', true],
    [['browser/wait'], 'browser', 'wait', true],
    [['browser/wait'], 'browser', 'browser_wait', true],
    [['browser/*'], 'browser', 'wait', true],
    [['notify/notify_user'], 'notify', 'notify_user', true],
  ])('scopes %j for %s/%s → %s', (scopes, category, tool, allowed) => {
    // risk: permissions
    expect(scopeAllows(scopes, category, tool)).toBe(allowed);
  });
});

describe('verifyCapabilityToken — scope check against the real tool', () => {
  const key = Buffer.alloc(32, 9);
  const token = (scopes: string[]) => issueCapabilityToken({ sub: 'workflow-run', scopes, expiresInSeconds: 300 }, key);

  it.each([
    ['meta/notify_user', 'notify', 'notify_user'],
    ['meta/vault_read_secrets', 'vault', 'vault_read_secrets'],
    ['meta/*', 'vault', 'vault_list'],
  ])('rejects a %s capability used on %s/%s', async(scope, category, tool) => {
    // risk: permissions — a meta token must never reach vault/* or notify/*.
    await expect(verifyCapabilityToken(token([scope]), key, { category, tool }))
      .rejects.toMatchObject({ code: 'scope' } satisfies Partial<CapabilityTokenError>);
  });

  it('accepts a browser/browser_wait capability on browser/wait', async() => {
    // risk: availability — colliding tools work once qualified.
    await expect(verifyCapabilityToken(token(['browser/browser_wait']), key, { category: 'browser', tool: 'wait' }))
      .resolves.toMatchObject({ sub: 'workflow-run' });
  });
});
