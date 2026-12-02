// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type PluginErrorCode =
  | 'invalid_manifest'
  | 'invalid_package'
  | 'untrusted_signature'
  | 'integrity_mismatch'
  | 'not_a_plugin'
  | 'consent_mismatch'
  | 'permission_denied'
  | 'not_installed'
  | 'invalid_state';

/** Every plugin install/store failure carries a stable code plus a human-readable message. */
export class PluginError extends Error {
  constructor(readonly code: PluginErrorCode, message: string) {
    super(message);
    this.name = 'PluginError';
  }
}
