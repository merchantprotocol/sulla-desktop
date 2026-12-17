// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Cycle-safe deep structural comparator for transcript messages and payloads.
 *
 * Ignores object keys whose value is `undefined` so `{ a: 1, b: undefined }`
 * compares equal to `{ a: 1 }`. Pure TypeScript with no mutable instance state.
 */
export class MessageEqualityComparator {
  constructor(private readonly maxDepth = 32) {}

  /** Fast-path structural comparison for two message-shaped objects. */
  sameMessage(
    left: { id?: unknown; kind?: unknown; createdAt?: unknown },
    right: { id?: unknown; kind?: unknown; createdAt?: unknown },
  ): boolean {
    if (left === right) return true;
    if (left.id !== right.id || left.kind !== right.kind || !Object.is(left.createdAt, right.createdAt)) {
      return false;
    }
    return this.equals(left, right);
  }

  /** Cycle-safe deep structural equality ignoring `undefined`-valued object keys. */
  equals(left: unknown, right: unknown): boolean {
    return this.compare(left, right, 0, new WeakMap<object, Set<object>>());
  }

  private compare(left: unknown, right: unknown, depth: number, visited: WeakMap<object, Set<object>>): boolean {
    if (Object.is(left, right)) return true;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
      return false;
    }
    if (depth >= this.maxDepth) return false;

    const seenForLeft = visited.get(left);
    if (seenForLeft?.has(right)) return true;
    if (seenForLeft) seenForLeft.add(right);
    else visited.set(left, new Set([right]));

    if (left instanceof Date || right instanceof Date) {
      return left instanceof Date && right instanceof Date && Object.is(left.getTime(), right.getTime());
    }

    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
      for (let index = 0; index < left.length; index++) {
        if (!this.compare(left[index], right[index], depth + 1, visited)) return false;
      }
      return true;
    }

    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = this.definedKeys(leftRecord);
    const rightKeys = this.definedKeys(rightRecord);
    if (leftKeys.length !== rightKeys.length) return false;

    for (const key of leftKeys) {
      if (!Object.hasOwn(rightRecord, key) || rightRecord[key] === undefined) return false;
      if (!this.compare(leftRecord[key], rightRecord[key], depth + 1, visited)) return false;
    }
    return true;
  }

  private definedKeys(record: Record<string, unknown>): string[] {
    const keys: string[] = [];
    for (const key of Object.keys(record)) {
      if (record[key] !== undefined) keys.push(key);
    }
    return keys;
  }
}
