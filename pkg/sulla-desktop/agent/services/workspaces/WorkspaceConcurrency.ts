// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Collapses concurrent calls for one key into one in-flight promise. 150
 * agents asking for the same repo within 10 s cause exactly one guest ensure;
 * the guest-side flock covers other Sulla processes.
 */
export class KeyedSingleFlight<T> {
  private readonly inFlight = new Map<string, Promise<T>>();

  run(key: string, action: () => Promise<T>): Promise<T> {
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const started = (async() => action())();
    this.inFlight.set(key, started);
    const clear = () => { if (this.inFlight.get(key) === started) this.inFlight.delete(key) };
    started.then(clear, clear);
    return started;
  }
}

/** Runs actions for one key strictly one after another (lease check-then-write). */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve });
    this.tails.set(key, current);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.tails.get(key) === current) this.tails.delete(key);
    }
  }
}

/**
 * Marks a repo's workspace as resetting. New ensures and attaches wait on
 * `whenOpen` until the reset finishes (successfully or not), so nobody
 * attaches to a container that is about to be removed.
 */
export class WorkspaceResetGate {
  private readonly closed = new Map<string, { done: Promise<void>; open: () => void }>();

  isResetting(repo: string): boolean {
    return this.closed.has(repo);
  }

  async whenOpen(repo: string): Promise<void> {
    while (this.closed.has(repo)) await this.closed.get(repo)!.done;
  }

  /** Closes the gate and returns the function that reopens it. Throws if a reset already runs. */
  close(repo: string): () => void {
    if (this.closed.has(repo)) throw new Error(`Workspace ${ repo } is already resetting`);
    let open!: () => void;
    const done = new Promise<void>(resolve => { open = resolve });
    const entry = { done, open };
    this.closed.set(repo, entry);
    return () => {
      if (this.closed.get(repo) === entry) this.closed.delete(repo);
      open();
    };
  }
}
