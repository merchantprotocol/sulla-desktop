// SPDX-License-Identifier: GPL-2.0-or-later

/** Reads existing main-process work ownership without starting an agent service. */
export class MainProcessUpdateInstallSafety {
  async getBusyReason(): Promise<string | undefined> {
    const { BackendGraphWebSocketService } = await import('@pkg/agent/services/BackendGraphWebSocketService');

    return BackendGraphWebSocketService.getUpdateInstallBlockReason();
  }
}
