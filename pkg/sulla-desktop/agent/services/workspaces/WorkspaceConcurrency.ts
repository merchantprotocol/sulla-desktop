// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AsyncLocalStorage } from 'node:async_hooks';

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
 *
 * Reentrant for readers: code running inside `withReader` for a repo (a
 * branch test run holding a token for its whole run) that enters again for
 * the same repo (its ensure, attach, detach) takes another token without
 * waiting. Waiting there would deadlock: a reset that closed in between
 * waits for the outer token, and the inner enter waits for the reset.
 */
export class WorkspaceResetGate {
  private readonly closed = new Map<string, { done: Promise<void>; open: () => void }>();
  private readonly readers = new Map<string, number>();
  private readonly drained = new Map<string, () => void>();
  /**
   * The read tokens the current async context holds, per repo. A token is
   * marked dead on release, so work the reader left running (an un-awaited
   * sweep, a timer) inherits the context but waits like any other reader.
   */
  private readonly held = new AsyncLocalStorage<ReadonlyMap<string, { live: boolean }>>();

  isResetting(repo: string): boolean {
    return this.closed.has(repo);
  }

  async whenOpen(repo: string): Promise<void> {
    while (this.closed.has(repo)) await this.closed.get(repo)!.done;
  }

  /** Waits while a reset runs, then holds a read token until the returned release is called. */
  async enter(repo: string): Promise<WorkspaceGateRelease> {
    if (!this.held.getStore()?.get(repo)?.live) await this.whenOpen(repo);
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

  /** Runs `action` holding a read token; nested enters for `repo` inside it do not wait. */
  async withReader<T>(repo: string, action: () => Promise<T>): Promise<T> {
    const release = await this.enter(repo);
    const token = { live: true };
    try {
      const held = new Map(this.held.getStore() ?? []);
      held.set(repo, token);
      return await this.held.run(held, action);
    } finally {
      token.live = false;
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
