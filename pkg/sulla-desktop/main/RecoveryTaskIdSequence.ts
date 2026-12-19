// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Gives each recovery trigger its own task ids (`<id>:<label><n>`). The
 * recovery scheduler deduplicates by id, so reusing a bare id would silently
 * drop a later trigger while an earlier stage still holds it.
 */
export class RecoveryTaskIdSequence {
  private sequence = 0;

  constructor(private readonly label: string) {}

  next<T extends { id: string }>(tasks: readonly T[]): T[] {
    const n = ++this.sequence;

    return tasks.map(task => ({ ...task, id: `${ task.id }:${ this.label }${ n }` }));
  }
}
