// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export class AgentWaitRequest {
  private constructor(readonly seconds: number, readonly reason: string, readonly wakeAt: Date) {}

  static create(seconds: unknown, reason: unknown, now = new Date()): AgentWaitRequest {
    const duration = Number(seconds);
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error('seconds must be a finite positive number.');
    }
    const explanation = typeof reason === 'string' ? reason.trim() : '';
    if (!explanation) {
      throw new Error('reason is required — provide a concise plain-English explanation of what you are waiting on.');
    }
    return new AgentWaitRequest(duration, explanation, new Date(now.getTime() + duration * 1000));
  }
}
