// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

export class AgentWaitRequest {
  private constructor(
    readonly seconds: number,
    readonly reason: string,
    readonly wakeAt: Date,
    readonly usedDefaultReason: boolean,
  ) {}

  static create(seconds: unknown, reason: unknown, now = new Date()): AgentWaitRequest {
    const duration = Number(seconds);
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error('seconds must be a finite positive number.');
    }
    const explanation = typeof reason === 'string' ? reason.trim() : '';
    const usedDefaultReason = !explanation;
    return new AgentWaitRequest(
      duration,
      explanation || 'Waiting for a scheduled check.',
      new Date(now.getTime() + duration * 1000),
      usedDefaultReason,
    );
  }
}
