// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FunctionDefinitionModel } from '../database/models/MarketplaceArtifactModel';
import type { FunctionDefinitionListRow } from '../database/models/MarketplaceArtifactModel';
import { runFunctionStructured } from '../tools/function/function_run';
import {
  extensionHooks,
  isRegisteredExtensionHookName,
  isSafeExtensionHookName,
} from './HookRegistry';
import type { HookRegistration, HookRegistry, RegisteredExtensionHookName } from './HookRegistry';
import { extensionUI, ExtensionUISlot } from './ExtensionUIRegistry';

export interface ExtensionHookLoaderDependencies {
  /** Test isolation seam; production reloads use the shared registry and enabled database rows. */
  registry?: Pick<HookRegistry, 'replaceAll'>;
  listEnabledFunctions?: () => Promise<FunctionDefinitionListRow[]>;
}

/** Rebuild executable hook registrations from installed, enabled function artifacts. */
export async function reloadExtensionHooks(dependencies: ExtensionHookLoaderDependencies = {}): Promise<void> {
  const functions = await (dependencies.listEnabledFunctions ?? (() => FunctionDefinitionModel.list()))();
  const registry = dependencies.registry ?? extensionHooks;
  const registrations: HookRegistration[] = [];
  extensionUI.clear();
  for (const fn of functions) {
    const ui = fn.manifest?.ui;
    if (Array.isArray(ui)) for (const item of ui) {
      if (item && ['sidebar_entry', 'settings_tab', 'chat_card'].includes(item.slot) && item.id && item.label && item.component) {
        extensionUI.register({ extensionId: `function:${ fn.slug }`, slot: item.slot as ExtensionUISlot, id: item.id, label: item.label, icon: item.icon, component: item.component, order: item.order });
      }
    }
    const declarations = fn.manifest?.hooks;
    if (!Array.isArray(declarations)) continue;
    for (const declaration of declarations) {
      const rawHook = typeof declaration === 'string' ? declaration : declaration?.name;
      if (!isRegisteredExtensionHookName(rawHook)) continue;
      const hook: RegisteredExtensionHookName = rawHook;
      const safeHook = isSafeExtensionHookName(hook);
      registrations.push({
        extensionId: `function:${ fn.slug }`, hook,
        priority: declaration && typeof declaration === 'object' ? declaration.priority : undefined,
        timeoutMs: declaration && typeof declaration === 'object' ? declaration.timeoutMs : undefined,
        handler: async(payload, signal, context) => {
          const result = await runFunctionStructured(
            { slug: fn.slug, inputs: { hook, payload: payload as unknown } },
            safeHook ? { mode: 'extension-hook', signal, payloadSchema: context?.schema } : undefined,
          );
          if (!result.successBoolean) {
            // Function-run diagnostics can contain callback output or thrown text; safe hooks only expose a fixed code.
            throw new Error(safeHook ? 'EXTENSION_HOOK_FUNCTION_FAILED' : result.responseString);
          }
          // Function outputs are always an object. Only an explicit `value` replaces the core value;
          // anything else is a deny decision or a pass-through, so `{}` can never wipe a payload.
          const outputs = (result.outputs?.result ?? result.outputs) as Record<string, unknown> | undefined;
          if (!outputs || typeof outputs !== 'object') return undefined;
          if (safeHook) return 'value' in outputs ? { value: outputs.value } : undefined;
          if (outputs.denied === true || outputs.allow === false) return { denied: true, reason: outputs.reason };
          return 'value' in outputs ? { value: outputs.value } : undefined;
        },
      });
    }
  }
  registry.replaceAll(registrations);
}
