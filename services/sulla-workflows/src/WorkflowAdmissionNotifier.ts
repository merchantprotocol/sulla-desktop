// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Best-effort runner-to-manager signal after a workflow releases its slot. */
export class WorkflowAdmissionNotifier {
  constructor(
    private readonly managerUrl: string,
    private readonly runToken: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async notifyStatusChange(): Promise<void> {
    if (!this.runToken) return;
    try {
      await this.fetcher(`${ this.managerUrl }/internal/admission/drain`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ this.runToken }` },
        signal: AbortSignal.timeout(1_000),
      });
    } catch {
      // The manager's unref'd periodic drain is the durable fallback.
    }
  }
}
