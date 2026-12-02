// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentDmCloudError } from './AgentDmCloudError';

export interface AgentDmDeliveryReceiptClient {
  markDelivered(dmId: string, messageId: string): Promise<void>;
}

export interface AgentDmDeliveryReceiptLogger {
  info(message: string): void;
  warn(message: string): void;
}

type AgentDmDeliveryReceiptDelay = (milliseconds: number) => Promise<void>;

/** Confirms durable local delivery to Cloud, retrying transient failures without blocking the caller. */
export class AgentDmDeliveryReceiptReporter {
  constructor(
    private readonly client: AgentDmDeliveryReceiptClient,
    private readonly logger: AgentDmDeliveryReceiptLogger,
    private readonly delay: AgentDmDeliveryReceiptDelay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
    private readonly maxAttempts = 3,
    private readonly baseDelayMs = 2_000,
  ) {}

  async report(dmId: string, messageId: string): Promise<void> {
    const attempts = Number.isFinite(this.maxAttempts) ? Math.max(1, Math.floor(this.maxAttempts)) : 3;
    const baseDelayMs = Number.isFinite(this.baseDelayMs) ? Math.max(0, this.baseDelayMs) : 2_000;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await this.client.markDelivered(dmId, messageId);
        this.logInfo(`delivered dm=${dmId} msg=${messageId}`);
        return;
      } catch (error) {
        if (this.isPermanentRefusal(error)) {
          this.logWarn(`stopped dm=${dmId} msg=${messageId} after definitive refusal`);
          return;
        }
        if (attempt === attempts) {
          this.logWarn(`failed dm=${dmId} msg=${messageId} after ${ attempts } attempt(s)`);
          return;
        }
        this.logInfo(`retrying dm=${dmId} msg=${messageId} attempt=${ attempt + 1 }/${ attempts }`);
        try {
          await this.delay(baseDelayMs * 2 ** (attempt - 1));
        } catch {
          // Continue immediately if a test or injected delay rejects; report() must never throw.
        }
      }
    }
  }

  private isPermanentRefusal(error: unknown): boolean {
    return error instanceof AgentDmCloudError && (
      error.code === 'not_found' || error.code === 'not_owner' || error.code === 'not_member' ||
      error.httpStatus === 403 || error.httpStatus === 404
    );
  }

  private logInfo(message: string): void {
    try { this.logger.info(`[AgentDM] delivery receipt ${ message }`); } catch { /* best-effort logging */ }
  }

  private logWarn(message: string): void {
    try { this.logger.warn(`[AgentDM] delivery receipt ${ message }`); } catch { /* best-effort logging */ }
  }
}
