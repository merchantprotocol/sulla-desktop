// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc, licensed under the GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The public web pages the app opens from its menus, tray, Preferences help,
 * update notices and first-run terms. Every value must be a page that exists
 * today; PublicLinks.spec.ts lists them and can check them live.
 */
export class PublicLinks {
  static readonly website = 'https://sulladesktop.com';
  static readonly documentation = 'https://docs.sulladesktop.com';
  static readonly installationGuide = 'https://docs.sulladesktop.com/installation_and_setup/first-time-installation-guide';
  static readonly releaseNotes = 'https://github.com/praxeic/sulla-desktop/releases';
  static readonly support = 'https://sulladesktop.com/support';
  static readonly terms = 'https://sulladesktop.com/terms';
  static readonly downloads = 'https://sulladesktop.com/downloads';

  static all(): readonly string[] {
    return [
      PublicLinks.website,
      PublicLinks.documentation,
      PublicLinks.installationGuide,
      PublicLinks.releaseNotes,
      PublicLinks.support,
      PublicLinks.terms,
      PublicLinks.downloads,
    ];
  }
}
