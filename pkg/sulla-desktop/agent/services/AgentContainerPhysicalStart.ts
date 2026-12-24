// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BaseThreadState } from '../nodes/Graph';
import type { AgentContainerLaunchKind } from './AgentContainerStartAdmission';

/** A runtime driver bound to the container being started. */
export interface AgentContainerPhysicalStartRuntimeDriver {
  start(signal?: AbortSignal): Promise<void>;
}

export interface AgentContainerPhysicalStartRequest {
  kind: AgentContainerLaunchKind;
  state: BaseThreadState;
  signal: AbortSignal | undefined;
  containerId: string;
}

export interface AgentContainerPhysicalStartAdmission {
  admit(
    kind: AgentContainerLaunchKind,
    state: BaseThreadState,
    signal: AbortSignal | undefined,
    start: (startSignal: AbortSignal) => Promise<void>,
  ): Promise<void>;
}

export interface AgentContainerPhysicalStartDependencies {
  startAdmission: AgentContainerPhysicalStartAdmission;
  runtimeDriverFor(containerId: string): AgentContainerPhysicalStartRuntimeDriver;
}

/** Performs one physical container start only after shared wake admission. */
export class AgentContainerPhysicalStart {
  constructor(private readonly dependencies: AgentContainerPhysicalStartDependencies) {}

  start(request: AgentContainerPhysicalStartRequest): Promise<void> {
    return this.dependencies.startAdmission.admit(
      request.kind,
      request.state,
      request.signal,
      startSignal => this.dependencies.runtimeDriverFor(request.containerId).start(startSignal),
    );
  }
}
