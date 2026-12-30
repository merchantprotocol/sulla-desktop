// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { defineAsyncComponent } from 'vue';

import ClerkIntegrationSettings from '../ClerkIntegrationSettings.vue';

import { IntegrationPanelRegistry } from './IntegrationPanelRegistry';

/** The panels Sulla ships with. Add a built-in integration screen here instead of a `v-if` on the detail page. */
export class BuiltInIntegrationPanels {
  register(registry: IntegrationPanelRegistry): IntegrationPanelRegistry {
    registry.registerBuiltIn({
      id:            'clerk-settings',
      integrationId: 'clerk',
      title:         'Account',
      order:         0,
      placement:     'account',
      hidesAccounts: true,
      // Loaded eagerly, exactly as the detail page imported it before the registry.
      component:     ClerkIntegrationSettings,
    });
    registry.registerBuiltIn({
      id:            'routing',
      integrationId: 'slack',
      title:         'Routing',
      order:         10,
      placement:     'tab',
      component:     defineAsyncComponent(() => import('./slack/SlackRoutingSettings.vue')),
    });
    registry.registerBuiltIn({
      id:            'activity',
      integrationId: 'slack',
      title:         'Activity',
      order:         20,
      placement:     'tab',
      component:     defineAsyncComponent(() => import('./slack/SlackActivityPanel.vue')),
    });
    return registry;
  }

  createRegistry(): IntegrationPanelRegistry {
    return this.register(new IntegrationPanelRegistry());
  }
}
