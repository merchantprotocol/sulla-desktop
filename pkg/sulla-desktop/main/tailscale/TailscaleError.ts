// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TailscaleErrorCode } from '@pkg/shared/tailscale';

/** Safe typed failure surface for Tailscale operations. Never includes auth material. */
export class TailscaleError extends Error {
  constructor(readonly code: TailscaleErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TailscaleError';
  }
}
