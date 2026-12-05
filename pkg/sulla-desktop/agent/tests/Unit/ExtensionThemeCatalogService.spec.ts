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
  HookRegistry,
  type ExtensionThemeAvailabilityPayload,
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
  const registry = new ExtensionThemeRegistry(new ThemePaletteValidator());
  const repository = new InMemoryThemeContributorRepository(extensions);
  const hooks = new InMemoryAvailabilityHooks();
  const dispatcher = new ExtensionThemeAvailabilityDispatcher(hooks);
  return { registry, repository, hooks, service: new ExtensionThemeCatalogService(registry, repository, dispatcher) };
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
    const service = new ExtensionThemeCatalogService(registry, repository, new ExtensionThemeAvailabilityDispatcher(hooks));

    await service.rebuild();

    expect(registry.getSnapshot().map(theme => theme.owner)).toEqual(['function:trusted-row']);
    expect(hooks.calls.map(call => call.extensionId)).toEqual(['function:trusted-row']);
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
      ['function:trusted-pack', 'soft-light'],
      ['function:bad-pack', 'valid'],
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

  it('retains the last complete catalog when the enabled-extension read fails', async() => {
    // risk: availability — a transient storage failure must not remove every enabled extension theme.
    const { registry, repository, hooks, service } = createCatalog([
      { slug: 'stable', manifest: { themes: [palette('stable', 'Stable')] } },
    ]);
    await service.rebuild();
    const acceptedSnapshot = registry.getSnapshot();
    hooks.calls.splice(0);
    repository.listEnabled = async() => { throw new Error('synthetic repository failure'); };

    expect(await service.rebuild()).toBeUndefined();
    expect(registry.getSnapshot()).toBe(acceptedSnapshot);
    expect(hooks.calls).toEqual([]);
  });

  it('preserves an owner snapshot for malformed manifest data while still publishing another owner', async() => {
    // risk: availability — a malformed theme field must not erase prior valid data or block a healthy extension.
    const { registry, repository, service } = createCatalog([
      { slug: 'stable', manifest: { themes: [palette('stable', 'Stable')] } },
      { slug: 'changed', manifest: { themes: [] } },
    ]);
    await service.rebuild();
    const stableTheme = registry.getSnapshot().find(theme => theme.owner === 'function:stable');
    const malformedManifest = Object.defineProperty({}, 'themes', {
      enumerable: true,
      get: () => { throw new Error('synthetic manifest accessor'); },
    });
    repository.replace([
      { slug: 'stable', manifest: malformedManifest },
      { slug: 'changed', manifest: { themes: [palette('new', 'New')] } },
    ]);

    const changes = await service.rebuild();

    expect(registry.getSnapshot().find(theme => theme.owner === 'function:stable')).toEqual(stableTheme);
    expect(registry.getSnapshot().map(theme => [theme.owner, theme.key])).toContainEqual(['function:changed', 'new']);
    expect(changes?.map(change => change.owner)).toEqual(['function:changed']);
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
    const service = new ExtensionThemeCatalogService(registry, repository, new ExtensionThemeAvailabilityDispatcher(hooks));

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
    const service = new ExtensionThemeCatalogService(registry, repository, new ExtensionThemeAvailabilityDispatcher(hooks));

    const staleRebuild = service.rebuild();
    const currentChanges = await service.rebuild();
    finishOldRead([{ slug: 'removed-before-read', manifest: { themes: [palette('stale', 'Stale')] } }]);
    const staleChanges = await staleRebuild;

    expect(currentChanges?.map(change => change.owner)).toEqual(['function:new']);
    expect(staleChanges).toBeUndefined();
    expect(registry.getSnapshot().map(theme => theme.owner)).toEqual(['function:new']);
    expect(hooks.calls.map(call => call.extensionId)).toEqual(['function:new']);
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
