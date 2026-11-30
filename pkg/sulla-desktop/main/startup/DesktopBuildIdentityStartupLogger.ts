// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

interface DesktopBuildLogger {
  info(message: string): void;
}

/** Writes the immutable build identity once through the main process's normal logger. */
export class DesktopBuildIdentityStartupLogger {
  constructor(
    private readonly logger: DesktopBuildLogger,
    private readonly appVersion: () => string,
    private readonly commitSha: string,
    private readonly expectedVaultImage: string,
  ) {}

  log(): void {
    const commit = this.commitSha.trim() || 'unknown';
    const vaultImage = this.expectedVaultImage.trim() || 'unavailable';

    this.logger.info(`[Sulla] Desktop build commit=${ commit } version=${ this.appVersion() } expected-vault-image=${ vaultImage }`);
  }
}
