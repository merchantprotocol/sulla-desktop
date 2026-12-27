// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type CleanupAction = () => Promise<unknown>;

export interface CleanupOutcome { label: string; ok: boolean; error?: string }

/**
 * Every agent, session, worktree and branch the harness creates registers its
 * undo here the moment it exists. `runAll` undoes them newest first, keeps
 * going past failures, and is idempotent, so the finally block and a
 * SIGINT/SIGTERM can both call it.
 */
export class CleanupLedger {
  private readonly actions: { id: number; label: string; action: CleanupAction }[] = [];
  private readonly outcomes: CleanupOutcome[] = [];
  private nextId = 1;
  private running: Promise<CleanupOutcome[]> | null = null;

  add(label: string, action: CleanupAction): number {
    const id = this.nextId++;
    this.actions.push({ id, label, action });
    return id;
  }

  /** Runs one entry now (e.g. a level's load is stopped before the next level) and drops it. */
  async runOne(id: number): Promise<void> {
    const index = this.actions.findIndex(entry => entry.id === id);
    if (index < 0) return;
    const [entry] = this.actions.splice(index, 1);
    await this.execute(entry.label, entry.action);
  }

  get pending(): number { return this.actions.length }

  runAll(): Promise<CleanupOutcome[]> {
    this.running ??= this.drain();
    return this.running;
  }

  private async drain(): Promise<CleanupOutcome[]> {
    while (this.actions.length) {
      const entry = this.actions.pop()!;
      await this.execute(entry.label, entry.action);
    }
    this.running = null;
    return [...this.outcomes];
  }

  private async execute(label: string, action: CleanupAction): Promise<void> {
    try {
      await action();
      this.outcomes.push({ label, ok: true });
    } catch (error) {
      this.outcomes.push({ label, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

/** Wires a ledger to SIGINT/SIGTERM so Ctrl-C still stops every load agent and removes every worktree. */
export class SignalCleanupTrap {
  private readonly handler = (signal: NodeJS.Signals) => { void this.onSignal(signal) };

  constructor(private readonly ledger: CleanupLedger, private readonly proc: NodeJS.Process = process, private readonly log: (line: string) => void = line => process.stderr.write(`${ line }\n`)) {}

  install(): void {
    this.proc.on('SIGINT', this.handler);
    this.proc.on('SIGTERM', this.handler);
  }

  uninstall(): void {
    this.proc.off('SIGINT', this.handler);
    this.proc.off('SIGTERM', this.handler);
  }

  private async onSignal(signal: NodeJS.Signals): Promise<void> {
    this.log(`[acceptance] ${ signal }: cleaning up ${ this.ledger.pending } item(s) before exit`);
    const outcomes = await this.ledger.runAll();
    for (const outcome of outcomes.filter(entry => !entry.ok)) this.log(`[acceptance] cleanup failed: ${ outcome.label }: ${ outcome.error }`);
    this.proc.exit(130);
  }
}
