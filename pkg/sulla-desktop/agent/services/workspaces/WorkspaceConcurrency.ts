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

/** Releases one read token. Idempotent. */
export type WorkspaceGateRelease = () => void;

/**
 * Reader/writer gate per repo. Ensure, attach, detach and install hold a
 * read token for their whole run; a reset is the writer. `close` first stops
 * new readers (writer preference, so a stream of attaches cannot starve a
 * reset), then waits for the readers already inside to drain, so a reset
 * never removes a container or checkout under a running ensure/attach/install.
 *
 * Code the reset itself calls (ensureDuringReset, restore) must not enter the
 * gate: it would wait for the reset it is part of.
 */
export class WorkspaceResetGate {
  private readonly closed = new Map<string, { done: Promise<void>; open: () => void }>();
  private readonly readers = new Map<string, number>();
  private readonly drained = new Map<string, () => void>();

  isResetting(repo: string): boolean {
    return this.closed.has(repo);
  }

  async whenOpen(repo: string): Promise<void> {
    while (this.closed.has(repo)) await this.closed.get(repo)!.done;
  }

  /** Waits while a reset runs, then holds a read token until the returned release is called. */
  async enter(repo: string): Promise<WorkspaceGateRelease> {
    await this.whenOpen(repo);
    this.readers.set(repo, (this.readers.get(repo) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.readers.get(repo) ?? 1) - 1;
      if (left > 0) {
        this.readers.set(repo, left);
        return;
      }
      this.readers.delete(repo);
      this.drained.get(repo)?.();
    };
  }

  /** Runs `action` holding a read token. */
  async withReader<T>(repo: string, action: () => Promise<T>): Promise<T> {
    const release = await this.enter(repo);
    try {
      return await action();
    } finally {
      release();
    }
  }

  /**
   * Closes the gate, waits until no reader is inside, and returns the
   * function that reopens it. Throws if a reset already runs.
   */
  async close(repo: string): Promise<() => void> {
    if (this.closed.has(repo)) throw new Error(`Workspace ${ repo } is already resetting`);
    let open!: () => void;
    const done = new Promise<void>(resolve => { open = resolve });
    const entry = { done, open };
    this.closed.set(repo, entry);
    const reopen = () => {
      if (this.closed.get(repo) === entry) this.closed.delete(repo);
      this.drained.delete(repo);
      open();
    };
    if ((this.readers.get(repo) ?? 0) > 0) {
      await new Promise<void>(resolve => this.drained.set(repo, resolve));
      this.drained.delete(repo);
    }
    return reopen;
  }
}
