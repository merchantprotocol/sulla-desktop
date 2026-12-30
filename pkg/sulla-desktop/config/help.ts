// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Praxeic Inc, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

import { PublicLinks } from '@pkg/config/publicLinks';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

/**
 * The docs site has no per-page Preferences help, so every Preferences help
 * button opens the documentation home rather than a page that returns 404.
 */
class PreferencesHelp {
  openUrl(_version: string): void {
    ipcRenderer.send('open-url-in-app', PublicLinks.documentation);
  }
}

export const Help = { preferences: new PreferencesHelp() };
