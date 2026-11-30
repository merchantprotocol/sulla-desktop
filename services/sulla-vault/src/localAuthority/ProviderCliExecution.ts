// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CallTimeline } from '../observability/CallTimeline.js';
import type { BrokerStreamSink } from './LocalAuthorityTypes.js';
import type { ProviderCliLeaseGrant, ProviderCliOperation } from './ProviderCliCapabilityService.js';

export interface ProviderCliExecutionInput {
  grant: ProviderCliLeaseGrant;
  operation: ProviderCliOperation;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  callId: string;
  signal: AbortSignal;
}

/** Adapter seam kept between provider-shaped HTTP ingress and the shared broker execution pipeline. */
export interface ProviderCliExecutionPort {
  executeProviderCli(input: ProviderCliExecutionInput, sink: BrokerStreamSink, timeline?: CallTimeline): Promise<void>;
}
