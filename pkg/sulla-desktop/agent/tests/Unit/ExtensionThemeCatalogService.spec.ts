// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import {
  ExtensionThemeAvailabilityDispatcher,
  ExtensionThemeCatalogService,
  FunctionThemeContributorRepository,
  type EnabledThemeExtension,
  type ExtensionThemeContributorRepository,
  type ThemeAvailabilityActionPayload,
} from '../../extensions/themes/ExtensionThemeCatalogService';
import { ExtensionThemeRegistry, type ExtensionThemeAvailabilityChange } from '../../extensions/themes/ExtensionThemeRegistry';
import { ThemePaletteValidator, type ThemePaletteColors } from '../../extensions/themes/ThemePaletteValidator';
import {
  EXTENSION_THEME_AVAILABILITY_SCHEMA,
  EXTENSION_THEME_CONTRIBUTIONS_SCHEMA,
  HookRegistry,
  isValidExtensionHookPayload,
  revokeAllExtensionHookGrants,
  setExtensionHookGrant,
  type ExtensionThemeContributionPayload,
  type ExtensionThemeAvailabilityPayload,
  type ExtensionHookPayloadSchema,
} from '../../extensions/HookRegistry';

const colors: ThemePaletteColors = {
  bg: '#FFFFFF',
  'surface-1': '#F4F4F4',
  'surface-2': '#EEEEEE',
  'surface-3': '#E5E5E5',
  text: '#000000',
  'text-secondary': '#666666',
  accent: '#3366CC',
};

function palette(key: string, label: string) {
  return { key, label, variants: [{ mode: 'light', colors: { ...colors } }] };
}

function dualModePalette(key: string, label: string) {
  return {
    key,
    label,
    variants: [
      { mode: 'light', colors: { ...colors } },
      { mode: 'dark', colors: { ...colors } },
    ],
  };
}

class InMemoryThemeContributorRepository implements ExtensionThemeContributorRepository {
  constructor(private extensions: readonly EnabledThemeExtension[]) {}

  async listEnabled(): Promise<readonly EnabledThemeExtension[]> {
    return this.extensions;
  }

  replace(extensions: readonly EnabledThemeExtension[]): void {
    this.extensions = extensions;
  }
}

class InMemoryAvailabilityHooks {
  readonly calls: Array<{ hook: string; extensionId: string; payload: ThemeAvailabilityActionPayload }> = [];

  async runActionForExtension(
    hook: 'on_theme_availability_changed',
    extensionId: string,
    payload: Readonly<ThemeAvailabilityActionPayload>,
  ): Promise<void> {
    this.calls.push({ hook, extensionId, payload });
  }
}

function createCatalog(extensions: readonly EnabledThemeExtension[]) {
  const paletteValidator = new ThemePaletteValidator();
  const registry = new ExtensionThemeRegistry(paletteValidator);
  const repository = new InMemoryThemeContributorRepository(extensions);
  const hooks = new InMemoryAvailabilityHooks();
  const contributionHooks = createContributionHooks(extensions);
  const dispatcher = new ExtensionThemeAvailabilityDispatcher(hooks);
  return {
    registry,
    repository,
    hooks,
    contributionHooks,
    service: new ExtensionThemeCatalogService(registry, repository, dispatcher, contributionHooks, paletteValidator),
  };
}

function createContributionHooks(
  extensions: readonly EnabledThemeExtension[],
  safeGranted: (extensionId: string) => boolean | Promise<boolean> = async() => true,
  handlerFor: (extensionId: string) => (payload: Readonly<ExtensionThemeContributionPayload>) => unknown | Promise<unknown> = () => async(payload) => ({ value: payload }),
): HookRegistry {
  const hooks = new HookRegistry({
    safeGranted: async(extensionId, hook) => hook === 'on_theme_availability_changed' && await safeGranted(extensionId),
    safeEnabled: async(extensionId, hook) => hook === 'theme_contributions' && extensions.some(extension => `function:${ extension.slug }` === extensionId),
    safeSchemas: {
      on_theme_availability_changed: EXTENSION_THEME_AVAILABILITY_SCHEMA,
      theme_contributions: EXTENSION_THEME_CONTRIBUTIONS_SCHEMA,
    },
  });
  for (const extension of extensions) {
    const owner = `function:${ extension.slug }`;
    hooks.register({ extensionId: owner, hook: 'theme_contributions', handler: handlerFor(owner) });
  }
  return hooks;
}

describe('headless extension theme catalog service', () => {
  it('derives owner identity from an enabled function row, not contribution data', async() => {
    // risk: permissions — a palette cannot impersonate another extension by choosing its owner.
    const repository = new FunctionThemeContributorRepository(async() => [{
      slug: 'trusted-row',
      name: 'Trusted row',
      description: '',
      manifest: { themes: [palette('soft', 'Soft')] },
      runtime: 'node',
      files: {},
      version: null,
      source_kind: 'user',
      user_edited: false,
      marketplace_template_id: null,
      marketplace_author: null,
      created_at: new Date(0),
      updated_at: new Date(0),
    }]);
    const registry = new ExtensionThemeRegistry(new ThemePaletteValidator());
    const hooks = new InMemoryAvailabilityHooks();
    const contributionHooks = createContributionHooks([{ slug: 'trusted-row', manifest: { themes: [palette('soft', 'Soft')] } }]);
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(hooks),
      contributionHooks,
      new ThemePaletteValidator(),
    );

    await service.rebuild();

    expect(registry.getSnapshot().map(theme => theme.owner)).toEqual(['function:trusted-row']);
    expect(hooks.calls.map(call => call.extensionId)).toEqual(['function:trusted-row']);
  });

  it('does not admit enabled manifest themes without the existing availability-action grant', async() => {
    // risk: permissions — being enabled is not enough to publish an extension-provided theme.
    const extensions = [
      { slug: 'granted', manifest: { themes: [palette('allowed', 'Allowed')] } },
      { slug: 'ungranted', manifest: { themes: [palette('denied', 'Denied')] } },
    ];
    const validator = new ThemePaletteValidator();
    const registry = new ExtensionThemeRegistry(validator);
    const repository = new InMemoryThemeContributorRepository(extensions);
    const availabilityHooks = new InMemoryAvailabilityHooks();
    const contributionHooks = createContributionHooks(extensions, extensionId => extensionId === 'function:granted');
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(availabilityHooks),
      contributionHooks,
      validator,
    );

    await service.rebuild();

    expect(registry.getSnapshot().map(theme => [theme.owner, theme.key])).toEqual([
      ['function:granted', 'allowed'],
    ]);
  });

  it('stores a contribution decision under the existing availability-action grant key', async() => {
    // risk: permissions — a contribution grant cannot create a parallel permission that bypasses revocation fencing.
    const owner = 'function:grant-alias';
    let grants: Record<string, Record<string, boolean>> = { [owner]: { on_theme_availability_changed: true } };
    const mutations: string[] = [];
    await setExtensionHookGrant(owner, 'theme_contributions', false, {
      registry: {
        withAuthorizationMutation: async(_extensionId, hook, mutation) => {
          mutations.push(hook);
          return await mutation();
        },
      },
      readGrants: async() => grants,
      writeGrants: async(next) => { grants = next; },
    });

    expect(mutations).toEqual(['on_theme_availability_changed']);
    expect(grants[owner]).toEqual({ on_theme_availability_changed: false });
    expect(grants[owner]).not.toHaveProperty('theme_contributions');
  });

  it('grants a contribution-only registration without requiring an availability action handler', async() => {
    // risk: permissions — theme contribution registration must be grantable through its existing persisted authorization key.
    const owner = 'function:contribution-only';
    let grants: Record<string, Record<string, boolean>> = {};
    const registry = new HookRegistry({
      safeGranted: async(extensionId, hook) => grants[extensionId]?.[hook] === true,
      safeEnabled: async() => true,
      safeSchemas: { theme_contributions: EXTENSION_THEME_CONTRIBUTIONS_SCHEMA },
    });
    registry.register({
      extensionId: owner,
      hook: 'theme_contributions',
      handler: async() => ({ value: { themes: [palette('only', 'Only')] } }),
    });

    await setExtensionHookGrant(owner, 'theme_contributions', true, {
      registry,
      readGrants: async() => grants,
      writeGrants: async(next) => { grants = next; },
    });
    const lease = await registry.filterThemeContributionsForExtension(owner, { themes: [] });

    expect(grants[owner]).toEqual({ on_theme_availability_changed: true });
    expect(lease?.providerId).toBe(owner);
    expect(lease?.value.themes).toEqual([palette('only', 'Only')]);
  });

  it('attributes additive filter results to their registered provider and isolates malformed siblings', async() => {
    // risk: permissions — a callback cannot claim another provider or make one invalid theme hide valid ones.
    const extensions = [{ slug: 'trusted', manifest: { themes: [palette('static', 'Static')] } }];
    const validator = new ThemePaletteValidator();
    const registry = new ExtensionThemeRegistry(validator);
    const repository = new InMemoryThemeContributorRepository(extensions);
    const availabilityHooks = new InMemoryAvailabilityHooks();
    const contributionHooks = createContributionHooks(
      extensions,
      async() => true,
      () => async() => ({
        owner: 'function:forged',
        value: {
          themes: [
            palette('dynamic', 'Dynamic'),
            { ...palette('forged', 'Forged'), owner: 'function:forged' },
          ],
        },
      }),
    );
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(availabilityHooks),
      contributionHooks,
      validator,
    );

    await service.rebuild();

    expect(registry.getSnapshot().map(theme => [theme.owner, theme.key])).toEqual([
      ['function:trusted', 'static'],
      ['function:trusted', 'dynamic'],
    ]);
  });

  it('fails closed for a malformed top-level callback result and cannot retain that owner’s prior themes', async() => {
    // risk: permissions — a malformed current callback must not preserve prior manifest or callback themes.
    const extensions: EnabledThemeExtension[] = [
      { slug: 'broken', manifest: { themes: [palette('old', 'Old')] } },
      { slug: 'healthy', manifest: { themes: [palette('healthy', 'Healthy')] } },
    ];
    let brokenCalls = 0;
    const validator = new ThemePaletteValidator();
    const registry = new ExtensionThemeRegistry(validator);
    const repository = new InMemoryThemeContributorRepository(extensions);
    const availabilityHooks = new InMemoryAvailabilityHooks();
    const contributionHooks = createContributionHooks(extensions, async() => true, owner => async(payload) => {
      if (owner === 'function:broken' && ++brokenCalls > 1) return { value: { themes: 'malformed' } };
      return { value: payload };
    });
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(availabilityHooks),
      contributionHooks,
      validator,
    );
    await service.rebuild();
    expect(registry.getSnapshot().map(theme => theme.owner)).toContain('function:broken');

    repository.replace([
      { slug: 'broken', manifest: { themes: [palette('current', 'Current')] } },
      { slug: 'healthy', manifest: { themes: [palette('healthy', 'Healthy')] } },
    ]);
    const changes = await service.rebuild();

    expect(registry.getSnapshot().map(theme => [theme.owner, theme.key])).toEqual([
      ['function:healthy', 'healthy'],
    ]);
    expect(changes?.some(change => change.owner === 'function:broken' && change.removedIds.length > 0)).toBe(true);
  });

  it('attributes valid manifest palettes to the enabled function identity and isolates malformed contributions', async() => {
    // risk: permissions — a theme payload cannot choose its recipient, and one invalid contribution cannot hide valid themes.
    const extensions: EnabledThemeExtension[] = [
      { slug: 'trusted-pack', manifest: { themes: [palette('soft-light', 'Soft Light')] } },
      { slug: 'bad-pack', manifest: { themes: [palette('bad', 'Bad'), palette('valid', 'Valid')] } },
    ];
    extensions[1].manifest = {
      themes: [
        { ...palette('bad', 'Bad'), owner: 'function:other-extension' },
        palette('valid', 'Valid'),
      ],
    };
    const isolated = createCatalog(extensions);

    const changes = await isolated.service.rebuild();

    expect(isolated.registry.getSnapshot().map(theme => [theme.owner, theme.key])).toEqual([
      ['function:bad-pack', 'valid'],
      ['function:trusted-pack', 'soft-light'],
    ]);
    expect(changes?.map(change => change.owner)).toEqual(['function:bad-pack', 'function:trusted-pack']);
    expect(isolated.hooks.calls).toHaveLength(2);
    expect(isolated.hooks.calls[0]).toMatchObject({
      hook: 'on_theme_availability_changed',
      extensionId: 'function:bad-pack',
      payload: { addedIds: ['extension:00660075006e006300740069006f006e003a006200610064002d007000610063006b:valid:light'], removedIds: [] },
    });
    expect(Object.keys(isolated.hooks.calls[0].payload).sort()).toEqual(['addedIds', 'removedIds']);
    expect(isolated.hooks.calls.some(call => call.extensionId === 'function:other-extension')).toBe(false);
  });

  it('caps manifest plus callback contributions per owner without blocking independent removals', async() => {
    // risk: lifecycle — one oversized combined owner batch cannot abort a complete generation and retain removed owners.
    const largeThemes = Array.from({ length: ExtensionThemeRegistry.MAX_CONTRIBUTIONS_PER_BATCH }, (_value, index) =>
      palette(`manifest-${ index }`, `Manifest ${ index }`),
    );
    const extensions: EnabledThemeExtension[] = [
      { slug: 'removed', manifest: { themes: [palette('old-owner-theme', 'Old owner')] } },
      { slug: 'large', manifest: { themes: largeThemes } },
    ];
    let includeCallbackTheme = false;
    const validator = new ThemePaletteValidator();
    const registry = new ExtensionThemeRegistry(validator);
    const repository = new InMemoryThemeContributorRepository(extensions);
    const availabilityHooks = new InMemoryAvailabilityHooks();
    const contributionHooks = createContributionHooks(extensions, async() => true, owner => async(payload) => {
      if (owner === 'function:large' && includeCallbackTheme) {
        return { value: { themes: [palette('callback-extra', 'Callback extra')] } };
      }
      return { value: payload };
    });
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(availabilityHooks),
      contributionHooks,
      validator,
    );
    await service.rebuild();
    expect(registry.getSnapshot().map(theme => theme.owner)).toContain('function:removed');
    expect(registry.getSnapshot().filter(theme => theme.owner === 'function:large')).toHaveLength(largeThemes.length);

    includeCallbackTheme = true;
    repository.replace([{ slug: 'large', manifest: { themes: largeThemes } }]);
    const changes = await service.rebuild();

    expect(changes?.some(change => change.owner === 'function:removed' && change.removedIds.length > 0)).toBe(true);
    expect(registry.getSnapshot().map(theme => theme.owner)).not.toContain('function:removed');
    expect(registry.getSnapshot().filter(theme => theme.owner === 'function:large')).toHaveLength(largeThemes.length);
  });

  it('emits only owner-scoped added/removed IDs after successful catalog changes, never on an unchanged rebuild', async() => {
    // risk: privacy — callbacks cannot receive selection or settings data and are not broadcast to unrelated extensions.
    const { registry, repository, hooks, service } = createCatalog([
      { slug: 'first', manifest: { themes: [palette('quiet', 'Quiet')] } },
      { slug: 'second', manifest: { themes: [palette('bright', 'Bright')] } },
    ]);

    await service.rebuild();
    hooks.calls.splice(0);
    expect(await service.rebuild()).toEqual([]);
    expect(hooks.calls).toEqual([]);

    const firstThemeId = registry.getSnapshot().find(theme => theme.owner === 'function:first')?.variants[0].id;
    repository.replace([{ slug: 'second', manifest: { themes: [palette('bright', 'Bright')] } }]);
    const changes = await service.rebuild();

    expect(changes).toHaveLength(1);
    expect(changes?.[0]).toEqual({ owner: 'function:first', addedIds: [], removedIds: [firstThemeId] });
    expect(hooks.calls).toEqual([{
      hook: 'on_theme_availability_changed',
      extensionId: 'function:first',
      payload: { addedIds: [], removedIds: [firstThemeId] },
    }]);
    expect(hooks.calls[0].payload).not.toHaveProperty('selectedTheme');
    expect(hooks.calls[0].payload).not.toHaveProperty('settings');
  });

  it('retains only previously validated themes whose owners still pass enabled and grant checks after an inventory read failure', async() => {
    // risk: permissions — an inventory outage cannot preserve themes for revoked or disabled owners.
    const enabled = new Set(['function:stable', 'function:disabled', 'function:revoked']);
    const granted = new Set(['function:stable', 'function:disabled', 'function:revoked']);
    const extensions = [
      { slug: 'stable', manifest: { themes: [palette('stable', 'Stable')] } },
      { slug: 'disabled', manifest: { themes: [palette('disabled', 'Disabled')] } },
      { slug: 'revoked', manifest: { themes: [palette('revoked', 'Revoked')] } },
    ];
    const validator = new ThemePaletteValidator();
    const registry = new ExtensionThemeRegistry(validator);
    const repository = new InMemoryThemeContributorRepository(extensions);
    const hooks = new InMemoryAvailabilityHooks();
    const contributionHooks = new HookRegistry({
      safeGranted: async(extensionId, hook) => hook === 'on_theme_availability_changed' && granted.has(extensionId),
      safeEnabled: async(extensionId, hook) => hook === 'theme_contributions' && enabled.has(extensionId),
      safeSchemas: { theme_contributions: EXTENSION_THEME_CONTRIBUTIONS_SCHEMA },
    });
    for (const extension of extensions) {
      const owner = `function:${ extension.slug }`;
      contributionHooks.register({ extensionId: owner, hook: 'theme_contributions', handler: async(payload) => ({ value: payload }) });
    }
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(hooks),
      contributionHooks,
      validator,
    );
    await service.rebuild();
    hooks.calls.splice(0);
    enabled.delete('function:disabled');
    granted.delete('function:revoked');
    repository.listEnabled = async() => { throw new Error('synthetic repository failure'); };

    const changes = await service.rebuild();

    expect(registry.getSnapshot().map(theme => [theme.owner, theme.key])).toEqual([['function:stable', 'stable']]);
    expect(changes?.map(change => change.owner)).toEqual(expect.arrayContaining(['function:disabled', 'function:revoked']));
    expect(hooks.calls.map(call => call.extensionId)).toEqual(expect.arrayContaining(['function:disabled', 'function:revoked']));
  });

  it('drops malformed current manifest data instead of retaining old themes, while publishing healthy owners', async() => {
    // risk: permissions — malformed current data must not keep themes after the owner's contribution grant is lost.
    const { registry, repository, service } = createCatalog([
      { slug: 'stable', manifest: { themes: [palette('stable', 'Stable')] } },
      { slug: 'changed', manifest: { themes: [] } },
    ]);
    await service.rebuild();
    const malformedManifest = Object.defineProperty({}, 'themes', {
      enumerable: true,
      get: () => { throw new Error('synthetic manifest accessor'); },
    });
    repository.replace([
      { slug: 'stable', manifest: malformedManifest },
      { slug: 'changed', manifest: { themes: [palette('new', 'New')] } },
    ]);

    const changes = await service.rebuild();

    expect(registry.getSnapshot().some(theme => theme.owner === 'function:stable')).toBe(false);
    expect(registry.getSnapshot().map(theme => [theme.owner, theme.key])).toContainEqual(['function:changed', 'new']);
    expect(changes?.map(change => change.owner)).toEqual(expect.arrayContaining(['function:changed', 'function:stable']));
  });

  it('keeps valid contributions published when one availability callback fails', async() => {
    // risk: availability — a failing optional extension callback must not roll back themes or starve another owner.
    const delivered: string[] = [];
    const hooks = {
      runActionForExtension: async(_hook: 'on_theme_availability_changed', extensionId: string) => {
        delivered.push(extensionId);
        if (extensionId === 'function:first') throw new Error('synthetic callback failure');
      },
    };
    const registry = new ExtensionThemeRegistry(new ThemePaletteValidator());
    const repository = new InMemoryThemeContributorRepository([
      { slug: 'first', manifest: { themes: [palette('first', 'First')] } },
      { slug: 'second', manifest: { themes: [palette('second', 'Second')] } },
    ]);
    const contributionHooks = createContributionHooks([
      { slug: 'first', manifest: { themes: [palette('first', 'First')] } },
      { slug: 'second', manifest: { themes: [palette('second', 'Second')] } },
    ]);
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(hooks),
      contributionHooks,
      new ThemePaletteValidator(),
    );

    await service.rebuild();

    expect(registry.getSnapshot().map(theme => theme.owner)).toEqual(['function:first', 'function:second']);
    expect(delivered).toEqual(['function:first', 'function:second']);
  });

  it('ignores stale in-flight extension inventory and does not publish its availability events', async() => {
    // risk: lifecycle — a late pre-removal catalog read must not resurrect a removed extension or run its hook.
    let finishOldRead!: (extensions: readonly EnabledThemeExtension[]) => void;
    const oldRead = new Promise<readonly EnabledThemeExtension[]>(resolve => { finishOldRead = resolve; });
    let call = 0;
    const repository: ExtensionThemeContributorRepository = {
      listEnabled: async() => {
        call += 1;
        return call === 1 ? oldRead : [{ slug: 'new', manifest: { themes: [palette('new', 'New')] } }];
      },
    };
    const registry = new ExtensionThemeRegistry(new ThemePaletteValidator());
    const hooks = new InMemoryAvailabilityHooks();
    const contributionHooks = createContributionHooks([{ slug: 'new', manifest: { themes: [palette('new', 'New')] } }]);
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(hooks),
      contributionHooks,
      new ThemePaletteValidator(),
    );

    const staleRebuild = service.rebuild();
    const currentChanges = await service.rebuild();
    finishOldRead([{ slug: 'removed-before-read', manifest: { themes: [palette('stale', 'Stale')] } }]);
    const staleChanges = await staleRebuild;

    expect(currentChanges?.map(change => change.owner)).toEqual(['function:new']);
    expect(staleChanges).toBeUndefined();
    expect(registry.getSnapshot().map(theme => theme.owner)).toEqual(['function:new']);
    expect(hooks.calls.map(call => call.extensionId)).toEqual(['function:new']);
  });

  it('drops a returned theme when its exact contribution grant is revoked while the callback is pending', async() => {
    // risk: permissions — an async result authorized before revocation cannot restore a previously visible theme.
    const owner = 'function:revoked';
    let granted = true;
    let calls = 0;
    let signalCallback!: () => void;
    const callbackStarted = new Promise<void>(resolve => { signalCallback = resolve; });
    let resolveReturn!: (value: unknown) => void;
    const pendingReturn = new Promise<unknown>(resolve => { resolveReturn = resolve; });
    const validator = new ThemePaletteValidator();
    const registry = new ExtensionThemeRegistry(validator);
    const repository = new InMemoryThemeContributorRepository([
      { slug: 'revoked', manifest: { themes: [palette('original', 'Original')] } },
    ]);
    const availabilityHooks = new InMemoryAvailabilityHooks();
    const contributionHooks = new HookRegistry({
      safeGranted: async() => granted,
      safeEnabled: async() => true,
      safeSchemas: { theme_contributions: EXTENSION_THEME_CONTRIBUTIONS_SCHEMA },
    });
    contributionHooks.register({
      extensionId: owner,
      hook: 'theme_contributions',
      handler: async(payload) => {
        calls += 1;
        if (calls === 1) return { value: payload };
        signalCallback();
        return await pendingReturn;
      },
    });
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(availabilityHooks),
      contributionHooks,
      validator,
    );
    await service.rebuild();
    expect(registry.getSnapshot().map(theme => theme.key)).toEqual(['original']);

    repository.replace([{ slug: 'revoked', manifest: { themes: [palette('new-current-data', 'Current')] } }]);
    const pendingRebuild = service.rebuild();
    await callbackStarted;
    await contributionHooks.withAuthorizationMutation(owner, 'on_theme_availability_changed', async() => { granted = false }, true);
    resolveReturn({ value: { themes: [palette('stale-return', 'Stale')] } });
    await pendingRebuild;

    expect(registry.getSnapshot()).toEqual([]);
  });

  it('keeps revoke-all revision fenced across revoke/regrant while a contribution is in flight', async() => {
    // risk: permissions — revoke-all followed by an ABA regrant cannot publish a callback lease authorized before revocation.
    const owner = 'function:revoke-all-aba';
    let grants: Record<string, Record<string, boolean>> = { [owner]: { on_theme_availability_changed: true } };
    let calls = 0;
    let signalCallback!: () => void;
    const callbackStarted = new Promise<void>(resolve => { signalCallback = resolve; });
    let resolveReturn!: (value: unknown) => void;
    const pendingReturn = new Promise<unknown>(resolve => { resolveReturn = resolve; });
    const validator = new ThemePaletteValidator();
    const registry = new ExtensionThemeRegistry(validator);
    const repository = new InMemoryThemeContributorRepository([
      { slug: 'revoke-all-aba', manifest: { themes: [palette('original', 'Original')] } },
    ]);
    const availabilityHooks = new InMemoryAvailabilityHooks();
    const contributionHooks = new HookRegistry({
      safeGranted: async(extensionId, hook) => grants[extensionId]?.[hook] === true,
      safeEnabled: async() => true,
      safeSchemas: { theme_contributions: EXTENSION_THEME_CONTRIBUTIONS_SCHEMA },
    });
    contributionHooks.register({
      extensionId: owner,
      hook: 'theme_contributions',
      handler: async(payload) => {
        calls += 1;
        if (calls === 1) return { value: payload };
        signalCallback();
        return await pendingReturn;
      },
    });
    const grantDependencies = {
      registry: contributionHooks,
      readGrants: async() => grants,
      writeGrants: async(next: Record<string, Record<string, boolean>>) => { grants = next; },
    };
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(availabilityHooks),
      contributionHooks,
      validator,
    );
    await service.rebuild();
    expect(registry.getSnapshot().map(theme => theme.key)).toEqual(['original']);

    const pendingRebuild = service.rebuild();
    await callbackStarted;
    await revokeAllExtensionHookGrants(owner, grantDependencies);
    await setExtensionHookGrant(owner, 'theme_contributions', true, grantDependencies);
    expect(grants[owner]).toEqual({ on_theme_availability_changed: true });
    resolveReturn({ value: { themes: [palette('stale-return', 'Stale')] } });
    const changes = await pendingRebuild;

    expect(changes?.some(change => change.owner === owner && change.removedIds.length > 0)).toBe(true);
    expect(registry.getSnapshot()).toEqual([]);
  });

  it('drops a pending contribution when its enabled provider registration is removed', async() => {
    // risk: lifecycle — disabling/removing a function while it returns cannot publish its old registration's theme.
    const owner = 'function:removed';
    let enabled = true;
    let calls = 0;
    let signalCallback!: () => void;
    const callbackStarted = new Promise<void>(resolve => { signalCallback = resolve; });
    let resolveReturn!: (value: unknown) => void;
    const pendingReturn = new Promise<unknown>(resolve => { resolveReturn = resolve; });
    const validator = new ThemePaletteValidator();
    const registry = new ExtensionThemeRegistry(validator);
    const repository = new InMemoryThemeContributorRepository([
      { slug: 'removed', manifest: { themes: [palette('original', 'Original')] } },
    ]);
    const availabilityHooks = new InMemoryAvailabilityHooks();
    const contributionHooks = new HookRegistry({
      safeGranted: async() => true,
      safeEnabled: async() => enabled,
      safeSchemas: { theme_contributions: EXTENSION_THEME_CONTRIBUTIONS_SCHEMA },
    });
    contributionHooks.register({
      extensionId: owner,
      hook: 'theme_contributions',
      handler: async(payload) => {
        calls += 1;
        if (calls === 1) return { value: payload };
        signalCallback();
        return await pendingReturn;
      },
    });
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(availabilityHooks),
      contributionHooks,
      validator,
    );
    await service.rebuild();
    expect(registry.getSnapshot().map(theme => theme.owner)).toEqual([owner]);

    const pendingRebuild = service.rebuild();
    await callbackStarted;
    enabled = false;
    contributionHooks.replaceAll([]);
    resolveReturn({ value: { themes: [palette('late', 'Late')] } });
    await pendingRebuild;

    expect(registry.getSnapshot()).toEqual([]);
  });

  it('rechecks earlier leases at publish after grant ABA during a later provider lookup', async() => {
    // risk: lifecycle — removal or grant revoke/regrant during awaited work cannot resurrect stale provider data.
    const firstOwner = 'function:first';
    const secondOwner = 'function:second';
    let secondGrantPending = false;
    let signalSecondGrant!: () => void;
    const secondGrantStarted = new Promise<void>(resolve => { signalSecondGrant = resolve; });
    let resolveSecondGrant!: (value: boolean) => void;
    const secondGrantResult = new Promise<boolean>(resolve => { resolveSecondGrant = resolve; });
    const validator = new ThemePaletteValidator();
    const registry = new ExtensionThemeRegistry(validator);
    const repository = new InMemoryThemeContributorRepository([
      { slug: 'first', manifest: { themes: [palette('first', 'First')] } },
      { slug: 'second', manifest: { themes: [palette('second', 'Second')] } },
    ]);
    const availabilityHooks = new InMemoryAvailabilityHooks();
    const contributionHooks = new HookRegistry({
      safeGranted: async(extensionId) => {
        if (extensionId === secondOwner && secondGrantPending) {
          signalSecondGrant();
          return await secondGrantResult;
        }
        return true;
      },
      safeEnabled: async() => true,
      safeSchemas: { theme_contributions: EXTENSION_THEME_CONTRIBUTIONS_SCHEMA },
    });
    contributionHooks.register({ extensionId: firstOwner, hook: 'theme_contributions', handler: async(payload) => ({ value: payload }) });
    contributionHooks.register({ extensionId: secondOwner, hook: 'theme_contributions', handler: async(payload) => ({ value: payload }) });
    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(availabilityHooks),
      contributionHooks,
      validator,
    );
    await service.rebuild();
    expect(registry.getSnapshot().map(theme => theme.owner)).toEqual([firstOwner, secondOwner]);

    secondGrantPending = true;
    const pendingRebuild = service.rebuild();
    await secondGrantStarted;
    // The grant is true both before and after, but the existing revision fence invalidates A's old lease.
    await contributionHooks.withAuthorizationMutation(firstOwner, 'on_theme_availability_changed', async() => undefined, true);
    resolveSecondGrant(true);
    await pendingRebuild;

    expect(registry.getSnapshot().map(theme => theme.owner)).toEqual([secondOwner]);
  });

  it('rejects malformed availability records and forwards only validated IDs to the exact contributor', async() => {
    // risk: permissions — an injected malformed change cannot target another extension or add arbitrary payload fields.
    const hooks = new InMemoryAvailabilityHooks();
    const dispatcher = new ExtensionThemeAvailabilityDispatcher(hooks);
    const owner = 'function:trusted';
    const ownerId = ExtensionThemeRegistry.encodeOwner(owner);
    const validId = `extension:${ ownerId }:soft:light`;

    expect(await dispatcher.dispatch({ owner, addedIds: [validId], removedIds: [] })).toBe(true);
    expect(await dispatcher.dispatch({ owner: 'function:other', addedIds: [validId], removedIds: [] } as ExtensionThemeAvailabilityChange)).toBe(false);
    expect(await dispatcher.dispatch({ owner, addedIds: [validId], removedIds: [], selection: 'dark' } as ExtensionThemeAvailabilityChange)).toBe(false);
    expect(await dispatcher.dispatch({ owner, addedIds: ['extension:someone-else:soft:light'], removedIds: [] } as ExtensionThemeAvailabilityChange)).toBe(false);
    const hostileChange = new Proxy({}, { getPrototypeOf: () => { throw new Error('synthetic proxy trap'); } });
    expect(await dispatcher.dispatch(hostileChange)).toBe(false);
    expect(hooks.calls).toEqual([{
      hook: 'on_theme_availability_changed',
      extensionId: owner,
      payload: { addedIds: [validId], removedIds: [] },
    }]);
  });

  it('uses the existing enabled/grant checks and never broadcasts an availability action', async() => {
    // risk: permissions — exact owner routing and persisted safe-hook authorization must gate callbacks.
    const owner = 'function:trusted';
    const other = 'function:other';
    const grants = new Set([owner, other]);
    const enabled = new Set([owner, other]);
    const grantChecks: string[] = [];
    const enabledChecks: string[] = [];
    const calls: string[] = [];
    const deliveredPayloads: unknown[] = [];
    const hooks = new HookRegistry({
      safeGranted: async(extensionId, hook) => {
        expect(hook).toBe('on_theme_availability_changed');
        grantChecks.push(extensionId);
        return grants.has(extensionId);
      },
      safeEnabled: async(extensionId) => {
        enabledChecks.push(extensionId);
        return enabled.has(extensionId);
      },
      safeSchemas: { on_theme_availability_changed: EXTENSION_THEME_AVAILABILITY_SCHEMA },
    });
    hooks.register({
      extensionId: owner,
      hook: 'on_theme_availability_changed',
      handler: async(payload) => {
        calls.push(owner);
        deliveredPayloads.push(payload);
        return Object.defineProperty({}, 'value', { enumerable: true, get: () => { throw new Error('synthetic malformed action result'); } });
      },
    });
    hooks.register({
      extensionId: other,
      hook: 'on_theme_availability_changed',
      handler: async() => { calls.push(other); },
    });
    const dispatcher = new ExtensionThemeAvailabilityDispatcher(hooks);
    const ownerId = ExtensionThemeRegistry.encodeOwner(owner);
    const payload = { addedIds: [`extension:${ ownerId }:quiet:light`], removedIds: [] };

    await dispatcher.dispatch({ owner, ...payload });
    await hooks.runAction('on_theme_availability_changed', payload);
    enabled.delete(owner);
    await dispatcher.dispatch({ owner, addedIds: [], removedIds: [`extension:${ ownerId }:quiet:light`] });
    enabled.add(owner);
    grants.delete(owner);
    await dispatcher.dispatch({ owner, addedIds: [`extension:${ ownerId }:quiet:light`], removedIds: [] });
    await hooks.runActionForExtension('on_theme_availability_changed', owner, {
      ...payload,
      selection: 'dark',
    } as unknown as Readonly<ExtensionThemeAvailabilityPayload>);

    expect(calls).toEqual([owner]);
    expect(deliveredPayloads).toEqual([payload]);
    expect(Object.keys(deliveredPayloads[0] as object).sort()).toEqual(['addedIds', 'removedIds']);
    expect(Object.isFrozen(deliveredPayloads[0])).toBe(true);
    expect(grantChecks).toEqual([owner, owner]);
    expect(enabledChecks).toEqual([owner, owner, owner]);
  });

  it('delivers complete 64-ID and larger owner-only deltas in bounded batches while denying a revoked owner', async() => {
    // risk: permissions — large valid theme deltas must reach only the exact granted owner, never an unrelated or revoked extension.
    const owner = 'function:a';
    const other = 'function:b';
    const enabled = new Set([owner, other]);
    const granted = new Set([owner, other]);
    const deliveries: Array<{ extensionId: string; payload: Readonly<ExtensionThemeAvailabilityPayload> }> = [];
    const paletteValidator = new ThemePaletteValidator();
    const registry = new ExtensionThemeRegistry(paletteValidator);
    const extensions: EnabledThemeExtension[] = [{ slug: 'a', manifest: { themes: [] } }];
    const repository = new InMemoryThemeContributorRepository(extensions);
    const hooks = new HookRegistry({
      safeGranted: async(extensionId, hook) => hook === 'on_theme_availability_changed' && granted.has(extensionId),
      safeEnabled: async(extensionId) => enabled.has(extensionId),
      safeSchemas: {
        on_theme_availability_changed: EXTENSION_THEME_AVAILABILITY_SCHEMA,
        theme_contributions: EXTENSION_THEME_CONTRIBUTIONS_SCHEMA,
      },
    });
    for (const extensionId of [owner, other]) {
      hooks.register<ExtensionThemeAvailabilityPayload>({
        extensionId,
        hook: 'on_theme_availability_changed',
        handler: async(payload) => { deliveries.push({ extensionId, payload }); },
      });
    }
    hooks.register({
      extensionId: owner,
      hook: 'theme_contributions',
      handler: async(payload) => ({ value: payload }),
    });

    const service = new ExtensionThemeCatalogService(
      registry,
      repository,
      new ExtensionThemeAvailabilityDispatcher(hooks),
      hooks,
      paletteValidator,
    );
    const ownerId = ExtensionThemeRegistry.encodeOwner(owner);
    const themesFor = (count: number) => Array.from({ length: count }, (_value, index) => {
      const suffix = String(index).padStart(2, '0');
      return dualModePalette(`theme-${ suffix }`, `Theme ${ suffix }`);
    });
    const expectedIdsFor = (count: number) => Array.from({ length: count }, (_value, index) => {
      const suffix = String(index).padStart(2, '0');
      return ['light', 'dark'].map(mode => `extension:${ ownerId }:theme-${ suffix }:${ mode }`);
    }).flat().sort();

    repository.replace([{ slug: 'a', manifest: { themes: themesFor(32) } }]);
    await service.rebuild();
    expect(deliveries).toEqual([{
      extensionId: owner,
      payload: { addedIds: expectedIdsFor(32), removedIds: [] },
    }]);
    expect(deliveries[0].payload.addedIds).toHaveLength(64);

    repository.replace([]);
    await service.rebuild();
    deliveries.splice(0);

    repository.replace([{ slug: 'a', manifest: { themes: themesFor(33) } }]);
    await service.rebuild();
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every(({ extensionId, payload }) =>
      extensionId === owner && payload.addedIds.length <= 64 && payload.removedIds.length === 0,
    )).toBe(true);
    expect(deliveries.flatMap(({ payload }) => payload.addedIds).sort()).toEqual(expectedIdsFor(33));
    expect(deliveries.flatMap(({ payload }) => payload.removedIds)).toEqual([]);

    granted.delete(owner);
    repository.replace([]);
    deliveries.splice(0);
    await service.rebuild();
    expect(deliveries).toEqual([]);
  });

  it('batches the maximum 128 added and 128 removed 1105-character IDs under the exact runtime envelope', async() => {
    // risk: availability — the largest valid owner diff must be complete, bounded, and serializable at the real /invoke boundary.
    const slug = 'a'.repeat(247);
    const owner = `function:${ slug }`;
    const other = 'function:other';
    const authorizedOwners = new Set([owner, other]);
    const enabledOwners = new Set([owner, other]);
    const grantChecks: string[] = [];
    const enabledChecks: string[] = [];
    const deliveries: Array<{ extensionId: string; payload: Readonly<ExtensionThemeAvailabilityPayload> }> = [];
    const hooks = new HookRegistry({
      safeGranted: async(extensionId, hook) => {
        grantChecks.push(extensionId);
        return hook === 'on_theme_availability_changed' && authorizedOwners.has(extensionId);
      },
      safeEnabled: async(extensionId, hook) => {
        enabledChecks.push(extensionId);
        return hook === 'on_theme_availability_changed' && enabledOwners.has(extensionId);
      },
      safeSchemas: { on_theme_availability_changed: EXTENSION_THEME_AVAILABILITY_SCHEMA },
    });
    for (const extensionId of [owner, other]) {
      hooks.register<ExtensionThemeAvailabilityPayload>({
        extensionId,
        hook: 'on_theme_availability_changed',
        handler: async(payload) => { deliveries.push({ extensionId, payload }); },
      });
    }

    const ownerId = ExtensionThemeRegistry.encodeOwner(owner);
    const idsFor = (prefix: string) => Array.from({ length: 128 }, (_value, index) => {
      const key = `${ prefix }-${ String(index).padStart(3, '0') }${ 'k'.repeat(64 - prefix.length - 4) }`;
      return `extension:${ ownerId }:${ key }:light`;
    }).sort();
    const addedIds = idsFor('new');
    const removedIds = idsFor('old');

    expect(owner).toHaveLength(256);
    expect(addedIds).toHaveLength(128);
    expect(removedIds).toHaveLength(128);
    expect([...addedIds, ...removedIds].every(id => id.length === 1_105)).toBe(true);

    const dispatcher = new ExtensionThemeAvailabilityDispatcher(hooks);
    expect(await dispatcher.dispatch({ owner, addedIds, removedIds })).toBe(true);

    expect(deliveries.length).toBeGreaterThan(1);
    expect(deliveries.every(({ extensionId, payload }) =>
      extensionId === owner &&
      payload.addedIds.length <= 64 &&
      payload.removedIds.length <= 64 &&
      isValidExtensionHookPayload(payload, EXTENSION_THEME_AVAILABILITY_SCHEMA) &&
      // Matches ExtensionLoader -> function_run /invoke: the runtime name is the slug, and the omitted version defaults to 1.0.0.
      Buffer.byteLength(JSON.stringify({
        name: slug,
        version: '1.0.0',
        inputs: { hook: 'on_theme_availability_changed', payload },
      }) ?? '', 'utf8') <= ExtensionThemeAvailabilityDispatcher.MAX_RUNTIME_REQUEST_BYTES,
    )).toBe(true);
    expect(deliveries.flatMap(({ payload }) => payload.addedIds).sort()).toEqual(addedIds);
    expect(deliveries.flatMap(({ payload }) => payload.removedIds).sort()).toEqual(removedIds);
    expect(grantChecks).toEqual(Array.from({ length: deliveries.length }, () => owner));
    expect(enabledChecks).toEqual(Array.from({ length: deliveries.length }, () => owner));

    authorizedOwners.delete(owner);
    const deliveredBeforeRevocation = deliveries.length;
    await dispatcher.dispatch({ owner, addedIds: [addedIds[0]], removedIds: [] });
    expect(deliveries).toHaveLength(deliveredBeforeRevocation);
  });

  it('rechecks authorization revision and exact registration while a later batch is awaiting its grant', async() => {
    // risk: permissions — a grant mutation or replacement between batches must fence the stale owner registration.
    const owner = 'function:batch-fence';
    const other = 'function:other';
    const ownerId = ExtensionThemeRegistry.encodeOwner(owner);
    const addedIds = Array.from({ length: 66 }, (_value, index) =>
      `extension:${ ownerId }:theme-${ String(index).padStart(2, '0') }:light`,
    );
    let grantChecks = 0;
    let signalSecondCheck!: () => void;
    const secondCheckStarted = new Promise<void>(resolve => { signalSecondCheck = resolve });
    let resolveSecondGrant!: (granted: boolean) => void;
    const secondGrant = new Promise<boolean>(resolve => { resolveSecondGrant = resolve });
    const originalCalls: Array<Readonly<ExtensionThemeAvailabilityPayload>> = [];
    const replacementCalls: Array<Readonly<ExtensionThemeAvailabilityPayload>> = [];
    const otherCalls: Array<Readonly<ExtensionThemeAvailabilityPayload>> = [];
    const hooks = new HookRegistry({
      safeGranted: async(extensionId, hook) => {
        if (hook !== 'on_theme_availability_changed' || extensionId !== owner) return false;
        grantChecks += 1;
        if (grantChecks === 2) {
          signalSecondCheck();
          return await secondGrant;
        }
        return true;
      },
      safeEnabled: async(extensionId, hook) =>
        hook === 'on_theme_availability_changed' && [owner, other].includes(extensionId),
      safeSchemas: { on_theme_availability_changed: EXTENSION_THEME_AVAILABILITY_SCHEMA },
    });
    hooks.register<ExtensionThemeAvailabilityPayload>({
      extensionId: owner,
      hook: 'on_theme_availability_changed',
      handler: async(payload) => { originalCalls.push(payload); },
    });
    hooks.register<ExtensionThemeAvailabilityPayload>({
      extensionId: other,
      hook: 'on_theme_availability_changed',
      handler: async(payload) => { otherCalls.push(payload); },
    });

    const pendingDispatch = new ExtensionThemeAvailabilityDispatcher(hooks).dispatch({ owner, addedIds, removedIds: [] });
    await secondCheckStarted;
    await hooks.withAuthorizationMutation(owner, 'on_theme_availability_changed', async() => undefined, true);
    hooks.replaceAll([{
      extensionId: owner,
      hook: 'on_theme_availability_changed',
      handler: (async(payload: Readonly<ExtensionThemeAvailabilityPayload>) => { replacementCalls.push(payload); }) as (value: Readonly<unknown>) => unknown,
    }]);
    resolveSecondGrant(true);
    await pendingDispatch;

    expect(grantChecks).toBe(2);
    expect(originalCalls).toHaveLength(1);
    expect(originalCalls[0].addedIds).toEqual(addedIds.slice(0, 64));
    expect(replacementCalls).toEqual([]);
    expect(otherCalls).toEqual([]);
  });

  it('retains the 64-item limit for generic safe-hook payload arrays', () => {
    // risk: safety — the theme-only size exception must not widen unrelated callback payloads.
    const genericSchema: ExtensionHookPayloadSchema = {
      type: 'object',
      fields: { ids: { type: 'array', items: { type: 'string' }, maxItems: 128 } },
    };

    expect(isValidExtensionHookPayload({ ids: Array.from({ length: 64 }, (_value, index) => `id-${ index }`) }, genericSchema)).toBe(true);
    expect(isValidExtensionHookPayload({ ids: Array.from({ length: 65 }, (_value, index) => `id-${ index }`) }, genericSchema)).toBe(false);
  });

  it('drops pending owner dispatches after grant mutation and stale registration replacement', async() => {
    // risk: lifecycle — revoke/regrant and disable/re-enable while authorization is pending cannot invoke an old registration.
    const owner = 'function:stale';
    let resolveGrant!: (granted: boolean) => void;
    let signalGrantCheck!: () => void;
    const grantCheckStarted = new Promise<void>(resolve => { signalGrantCheck = resolve; });
    const grantCheck = new Promise<boolean>(resolve => { resolveGrant = resolve; });
    const calls: string[] = [];
    const hooks = new HookRegistry({
      safeEnabled: async() => true,
      safeGranted: async() => {
        signalGrantCheck();
        return await grantCheck;
      },
      safeSchemas: { on_theme_availability_changed: EXTENSION_THEME_AVAILABILITY_SCHEMA },
    });
    const registerOld = () => hooks.register({
      extensionId: owner,
      hook: 'on_theme_availability_changed',
      handler: async() => { calls.push('old'); },
    });
    const payload = {
      addedIds: [`extension:${ ExtensionThemeRegistry.encodeOwner(owner) }:stale:light`],
      removedIds: [],
    };
    registerOld();

    const pending = hooks.runActionForExtension('on_theme_availability_changed', owner, payload);
    await grantCheckStarted;
    await hooks.withAuthorizationMutation(owner, 'on_theme_availability_changed', async() => undefined, true);
    hooks.replaceAll([{
      extensionId: owner,
      hook: 'on_theme_availability_changed',
      handler: async() => { calls.push('new'); },
    }]);
    resolveGrant(true);
    await pending;

    expect(calls).toEqual([]);
    await hooks.runActionForExtension('on_theme_availability_changed', owner, payload);
    expect(calls).toEqual(['new']);
  });
});
