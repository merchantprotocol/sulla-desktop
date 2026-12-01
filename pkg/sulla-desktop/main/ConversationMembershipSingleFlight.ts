// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Collapses concurrent membership requests for the same key (one server id or
 * one invite token) into a single in-flight promise, so repeated join/accept
 * clicks issue one Cloud POST. The slot frees as soon as the request settles.
 */
export class ConversationMembershipSingleFlight<T> {
  private readonly inFlight = new Map<string, Promise<T>>();

  run(key: string, request: () => Promise<T>): Promise<T> {
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const started = Promise.resolve().then(request);
    const tracked = started.finally(() => {
      if (this.inFlight.get(key) === tracked) this.inFlight.delete(key);
    });
    this.inFlight.set(key, tracked);
    return tracked;
  }
}
