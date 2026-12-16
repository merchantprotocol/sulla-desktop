// Sulla Desktop · https://sulla-desktop.com
// SPDX-License-Identifier: GPL-2.0-or-later

import { withoutAgentContainerRuntime, currentAgentContainerRuntime } from './AgentContainerRuntimeRegistry';
import { withoutProviderExecutionTransport, hasProviderExecutionTransportScope } from '../languagemodels/ProviderExecutionTransport';

/**
 * Deliveries to another conversation (heartbeat beats, parked-agent wakes, job messages) must not
 * inherit the caller's container runtime or provider transport. The target enters its own lifecycle.
 */
export class AmbientAgentScope {
  static active(): boolean {
    return currentAgentContainerRuntime() !== undefined || hasProviderExecutionTransportScope();
  }
  static exit<T>(action: () => T): T {
    return withoutAgentContainerRuntime(() => withoutProviderExecutionTransport(action));
  }
}
