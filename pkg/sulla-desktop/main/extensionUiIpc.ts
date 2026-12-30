// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FunctionDefinitionModel, IntegrationDefinitionModel } from '../agent/database/models/MarketplaceArtifactModel';
import { SullaSettingsModel } from '../agent/database/models/SullaSettingsModel';
import { isExtensionPermissionHookName, listExtensionHookAuditEvents, revokeAllExtensionHookGrants, setExtensionHookGrant } from '../agent/extensions/HookRegistry';
import type { ExtensionPermissionHookName } from '../agent/extensions/HookRegistry';
import { extensionUI, ExtensionUISlot } from '../agent/extensions/ExtensionUIRegistry';
import { IntegrationPanelDocumentReader } from '../agent/extensions/IntegrationPanelDocumentReader';
import { IntegrationPanelSettingsStore } from '../agent/extensions/IntegrationPanelSettingsStore';
import type { IntegrationPanelSettingsRef } from '../agent/extensions/IntegrationPanelSettingsStore';
import { LocalExtensionMetadataReader } from '../agent/extensions/LocalExtensionMetadataReader';
import { resolveAllIntegrationsDirs, resolveSullaFunctionsDir } from '../agent/utils/sullaPaths';

import type { IpcController, IpcRegistrar } from './ipc/IpcController';

export interface ExtensionUiIpcDependencies {
  /** Returns `notReady` while the DB is down; the permissions list passes `null` so callers can tell "not ready" from "none installed". */
  readGuard: { run<T>(label: string, read: () => Promise<T>, fallback: T): Promise<T> };
  /** Subscribe to hook audit events (lazy-loaded HookRegistry). */
  onHookAudit(listener: (event: { outcome: string }) => void): Promise<unknown>;
  /** Push to every open window. */
  broadcast(channel: string, payload: unknown): void;
  /** Reads installed extensions from disk. Defaults to the sulla home and resources directories. */
  localMetadata?: Pick<LocalExtensionMetadataReader, 'list'>;
  /** Reads plugin integration panel HTML for the sandboxed frame. Defaults to the installed functions directory. */
  panelDocuments?: Pick<IntegrationPanelDocumentReader, 'read'>;
  /** Namespaced settings for plugin integration panels. Defaults to the Sulla settings store. */
  panelSettings?:  Pick<IntegrationPanelSettingsStore, 'get' | 'set'>;
}

type PermissionRows = Awaited<ReturnType<ExtensionUiIpcController['listPermissions']>>;

/** extensions-ui:* and extension-permissions:* — extension UI slots and hook/integration grants. */
export class ExtensionUiIpcController implements IpcController {
  private readonly localMetadata: Pick<LocalExtensionMetadataReader, 'list'>;
  private readonly panelDocuments: Pick<IntegrationPanelDocumentReader, 'read'>;
  private readonly panelSettings: Pick<IntegrationPanelSettingsStore, 'get' | 'set'>;

  constructor(private readonly ipc: IpcRegistrar, private readonly deps: ExtensionUiIpcDependencies) {
    this.localMetadata = deps.localMetadata ?? new LocalExtensionMetadataReader({
      functionsDirs:    [resolveSullaFunctionsDir()],
      integrationsDirs: resolveAllIntegrationsDirs(),
      listUi:           extensionId => extensionUI.list().filter(item => item.extensionId === extensionId),
      logger:           { warn: message => console.warn(message) },
    });
    this.panelDocuments = deps.panelDocuments ?? new IntegrationPanelDocumentReader({
      functionsDirs: [resolveSullaFunctionsDir()],
      listUi:        () => extensionUI.list('integration_panel'),
    });
    this.panelSettings = deps.panelSettings ?? new IntegrationPanelSettingsStore({
      listUi:   () => extensionUI.list('integration_panel'),
      settings: { get: (key, fallback) => SullaSettingsModel.get(key, fallback), set: (key, value, cast) => SullaSettingsModel.set(key, value, cast) },
    });
  }

  async listPermissions() {
    const [functions, integrations, grants, integrationGrants, hiddenRailItems] = await Promise.all([
      FunctionDefinitionModel.list(),
      IntegrationDefinitionModel.list(),
      SullaSettingsModel.get('extensionHookGrants', {}),
      SullaSettingsModel.get('integrationPackageGrants', {}),
      SullaSettingsModel.get('extensionHiddenRailItems', []),
    ]);
    const hookExtensions = functions.map(fn => {
      const hooks = Array.isArray(fn.manifest?.hooks) ? fn.manifest.hooks.map((item: any) => typeof item === 'string' ? item : item?.name)
        .filter(isExtensionPermissionHookName) : [];
      const extensionId = `function:${ fn.slug }`;
      const extensionGrants = grants?.[extensionId] || {};
      const visibleGrants = { ...extensionGrants };
      if (hooks.includes('theme_contributions')) {
        // Theme contributions share the existing availability-action grant key.
        visibleGrants.theme_contributions = extensionGrants.on_theme_availability_changed === true;
      }
      return {
        extensionId, slug: fn.slug, name: fn.name, description: fn.description,
        publisher: fn.marketplace_author || (fn.source_kind === 'user' ? 'You' : 'Unknown publisher'),
        version: fn.version, hooks, grants: visibleGrants,
        ui: extensionUI.list().filter(item => item.extensionId === extensionId),
        hiddenFromRail: hiddenRailItems.includes(extensionId),
      };
    }).filter(item => item.hooks.length || item.ui.length);
    const integrationExtensions = integrations.map(item => {
      const version = item.version || item.manifest?.version || '0.0.0';
      const permissions = Array.isArray(item.manifest?.permissions) ? item.manifest.permissions : [];
      const key = `${ item.manifest?.id || item.slug }@${ version }`;
      return { extensionId: `integration:${ item.slug }`, slug:item.slug, name:item.name, description:item.description, publisher:item.marketplace_author || (item.source_kind === 'user' ? 'You' : 'Unknown publisher'), version, hooks:[], grants:{}, ui:[], hiddenFromRail:false, integration:{ id:item.manifest?.id || item.slug, version, permissions, granted:integrationGrants?.[key]?.granted === true } };
    }).filter(item => item.integration.permissions.length);
    return [...hookExtensions, ...integrationExtensions];
  }

  register(): void {
    // Permission prompts are informational and never park the hook or chat.
    void this.deps.onHookAudit((event) => {
      if (event.outcome === 'permission_denied') this.deps.broadcast('extension-permission-needed', event);
    });
    this.ipc.handle('extensions-ui:list', (_event, slot?: ExtensionUISlot) => extensionUI.list(slot));
    this.ipc.handle('extensions-ui:panel-document', (_event, input: { extensionId: string; panelId: string }) => this.panelDocuments.read(String(input?.extensionId || ''), String(input?.panelId || '')));
    // The renderer passes the panel's registered identity, never anything the plugin frame sent; the store re-checks it.
    this.ipc.handle('extensions-ui:panel-settings-get', (_event, ref: IntegrationPanelSettingsRef) => this.panelSettings.get(ref));
    this.ipc.handle('extensions-ui:panel-settings-set', (_event, ref: IntegrationPanelSettingsRef, values: unknown) => this.panelSettings.set(ref, values));
    // Disk-only: paints the installed list before the DB is up. Grants arrive with extension-permissions:list.
    this.ipc.handle('extension-permissions:local', () => this.localMetadata.list());
    // null while the DB is down (not []), so the UI shows "available when Sulla finishes starting" instead of "none installed".
    this.ipc.handle('extension-permissions:list', () => this.deps.readGuard.run<PermissionRows | null>('extension-permissions:list', () => this.listPermissions(), null));
    this.ipc.handle('extension-permissions:audit', () => listExtensionHookAuditEvents());
    this.ipc.handle('extension-permissions:set-hook', async(_event, input: { extensionId: string; hook: ExtensionPermissionHookName; granted: boolean }) => {
      if (!isExtensionPermissionHookName(input?.hook)) throw new Error(`Unknown extension hook: ${ input?.hook }`);
      await setExtensionHookGrant(input.extensionId, input.hook, input.granted);
    });
    this.ipc.handle('extension-permissions:revoke-all', async(_event, extensionId?: string) => {
      await revokeAllExtensionHookGrants(extensionId);
    });
    this.ipc.handle('extension-permissions:set-rail-hidden', async(_event, input: { extensionId: string; hidden: boolean }) => {
      const current = await SullaSettingsModel.get('extensionHiddenRailItems', []);
      const next = input.hidden ? [...new Set([...current, input.extensionId])] : current.filter((id: string) => id !== input.extensionId);
      await SullaSettingsModel.set('extensionHiddenRailItems', next, 'json');
    });
  }
}
