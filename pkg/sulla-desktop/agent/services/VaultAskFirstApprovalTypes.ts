// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { HumanWaitScope } from './HumanWaitAwareDeadline';
import type { BrokerExecuteRequest, BrokerExecuteResponse } from '../../vault-broker';

/** Input passed to VaultAskFirstApprovalBridge when executing a Vault-brokered request. */
export interface VaultAskFirstExecutionOptions {
  /** Execute the broker request (first attempt has no approvalId; approved retry supplies approvalId + fresh deadline). */
  readonly execute: (approvalId?: string) => Promise<BrokerExecuteResponse>;
  /** Thread / conversation id where the Decide card should appear (also synced to Decide page). */
  readonly conversationId?: string;
  /** Chat channel name for the Decide card (defaults to 'sulla-desktop'). */
  readonly channel?: string;
  /** Tool name shown on the Decide card (e.g. 'twilio_send_message', 'vault_request'). */
  readonly toolName?: string;
  /** Human-readable integration label override (e.g. 'Twilio'). */
  readonly integrationLabel?: string;
  /** Safe, non-secret summary fields merged into the Decide card if Vault did not supply them. */
  readonly safeDetails?: Readonly<Record<string, string>>;
  /** Caller disconnect / session revocation signal (must NOT be the short upstream HTTP timeout). */
  readonly signal?: AbortSignal;
  /** Pauses Desktop's tool-execution deadline while the human reviews the Decide card. */
  readonly humanWaitScope?: HumanWaitScope;
  /** Optional decision timeout override in ms (defaults to 10 minutes, aligned with Vault pending TTL). */
  readonly timeoutMs?: number;
  /** Original request metadata fallback if needed for display. */
  readonly fallbackRequest?: Readonly<Pick<BrokerExecuteRequest, 'method' | 'url' | 'ref'>>;
}

/** Shared port implemented by VaultAskFirstApprovalBridge. */
export interface VaultAskFirstExecutor {
  executeWithApproval(options: VaultAskFirstExecutionOptions): Promise<BrokerExecuteResponse>;
}
