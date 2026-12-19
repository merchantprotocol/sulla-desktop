// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CapabilityTokenClaims } from './capabilityToken.js';

/** Serializable identity carried with every catalog tool invocation. */
export interface ToolExecutionContext extends CapabilityTokenClaims {
  request_id:        string;
  /** True when the tool call was relayed from a remote/cloud server agent rather than Desktop/local container. */
  on_server?:        boolean;
  /** Exact signed credential authority propagated from the verified token. */
  credential_scope?: {
    integration_id?: string;
    account_id?:     string;
    item_id?:        string;
    repository?:    string;
  };
}
