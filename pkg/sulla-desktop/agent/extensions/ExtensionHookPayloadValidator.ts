// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ExtensionHookPayloadSchema, HookPayloadSchemaNode } from './HookRegistry';

const MAX_SAFE_HOOK_DEPTH = 8;
const MAX_SAFE_HOOK_NODES = 256;
const MAX_SAFE_HOOK_ARRAY_ITEMS = 64;
const MAX_SAFE_HOOK_ARRAY_ITEMS_CEILING = 128;
const MAX_SAFE_HOOK_STRING_LENGTH = 4_096;
const MAX_SAFE_HOOK_BYTES = 16_384;
export const INVALID_EXTENSION_HOOK_PAYLOAD = Symbol('invalid-extension-hook-payload');

/** Builds independent JSON projections and enforces exact schemas and global size/depth limits. */
export class ExtensionHookPayloadValidator {
  project(value: unknown, schema: ExtensionHookPayloadSchema): Record<string, unknown> | typeof INVALID_EXTENSION_HOOK_PAYLOAD {
    try {
      if (!schema || schema.type !== 'object' || !schema.fields || typeof schema.fields !== 'object') return INVALID_EXTENSION_HOOK_PAYLOAD;
      const maxBytes = schema.maxBytes === undefined ? MAX_SAFE_HOOK_BYTES : schema.maxBytes;
      const maxArrayItems = schema.maxArrayItems ?? MAX_SAFE_HOOK_ARRAY_ITEMS;
      if (!Number.isInteger(maxBytes) || maxBytes < 1) return INVALID_EXTENSION_HOOK_PAYLOAD;
      if (!Number.isInteger(maxArrayItems) || maxArrayItems < 1 || maxArrayItems > MAX_SAFE_HOOK_ARRAY_ITEMS_CEILING) return INVALID_EXTENSION_HOOK_PAYLOAD;
      if (Object.keys(schema.fields).some(key => !key || key === '__proto__' || key === 'constructor' || key === 'prototype')) return INVALID_EXTENSION_HOOK_PAYLOAD;
      const state = { nodes: 0, seen: new WeakSet<object>(), maxArrayItems };
      const result = this.cloneObject(value, schema.fields, state, 0);
      if (result === INVALID_EXTENSION_HOOK_PAYLOAD) return INVALID_EXTENSION_HOOK_PAYLOAD;
      const encoded = JSON.stringify(result);
      if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > Math.min(MAX_SAFE_HOOK_BYTES, maxBytes)) return INVALID_EXTENSION_HOOK_PAYLOAD;
      return result;
    } catch {
      return INVALID_EXTENSION_HOOK_PAYLOAD;
    }
  }

  freeze<T>(value: T): Readonly<T> {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const child of Object.values(value as Record<string, unknown>)) this.freeze(child);
      Object.freeze(value);
    }
    return value;
  }

  preserveImmutable(candidate: any, original: any, schema: ExtensionHookPayloadSchema): unknown {
    const mergeObject = (next: any, previous: any, fields: Readonly<Record<string, HookPayloadSchemaNode>>): Record<string, unknown> => {
      const result: Record<string, unknown> = {};
      for (const [key, node] of Object.entries(fields)) {
        const hasNext = next && Object.prototype.hasOwnProperty.call(next, key);
        const hasPrevious = previous && Object.prototype.hasOwnProperty.call(previous, key);
        if (!hasNext && !hasPrevious) continue;
        if (!hasNext || !node.mutable) {
          if (hasPrevious) result[key] = previous[key];
          continue;
        }
        const nextValue = next[key];
        const previousValue = hasPrevious ? previous[key] : undefined;
        if (node.type === 'object' && nextValue && typeof nextValue === 'object' && previousValue && typeof previousValue === 'object') {
          result[key] = mergeObject(nextValue, previousValue, node.fields);
        } else {
          result[key] = nextValue;
        }
      }
      return result;
    };
    return mergeObject(candidate, original, schema.fields);
  }

  private cloneObject(
    value: unknown,
    fields: Readonly<Record<string, HookPayloadSchemaNode>>,
    state: { nodes: number; seen: WeakSet<object>; maxArrayItems: number },
    depth: number,
  ): Record<string, unknown> | typeof INVALID_EXTENSION_HOOK_PAYLOAD {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > MAX_SAFE_HOOK_DEPTH || !this.isPlainObject(value)) return INVALID_EXTENSION_HOOK_PAYLOAD;
    if (state.seen.has(value)) return INVALID_EXTENSION_HOOK_PAYLOAD;
    state.seen.add(value);
    state.nodes++;
    if (state.nodes > MAX_SAFE_HOOK_NODES) return INVALID_EXTENSION_HOOK_PAYLOAD;
    const own = this.readOwnDataProperties(value);
    if (own === INVALID_EXTENSION_HOOK_PAYLOAD) return INVALID_EXTENSION_HOOK_PAYLOAD;
    const allowed = new Set(Object.keys(fields));
    if (Object.keys(own).some(key => !allowed.has(key))) return INVALID_EXTENSION_HOOK_PAYLOAD;
    const clone: Record<string, unknown> = {};
    for (const [key, schema] of Object.entries(fields)) {
      if (!Object.prototype.hasOwnProperty.call(own, key)) {
        if (!schema.optional) return INVALID_EXTENSION_HOOK_PAYLOAD;
        continue;
      }
      const cloned = this.cloneNode(own[key], schema, state, depth + 1);
      if (cloned === INVALID_EXTENSION_HOOK_PAYLOAD) return INVALID_EXTENSION_HOOK_PAYLOAD;
      clone[key] = cloned;
    }
    state.seen.delete(value);
    return clone;
  }

  private cloneNode(
    value: unknown,
    schema: HookPayloadSchemaNode,
    state: { nodes: number; seen: WeakSet<object>; maxArrayItems: number },
    depth: number,
  ): unknown | typeof INVALID_EXTENSION_HOOK_PAYLOAD {
    if (depth > MAX_SAFE_HOOK_DEPTH) return INVALID_EXTENSION_HOOK_PAYLOAD;
    state.nodes++;
    if (state.nodes > MAX_SAFE_HOOK_NODES) return INVALID_EXTENSION_HOOK_PAYLOAD;
    switch (schema.type) {
      case 'string':
        if (typeof value !== 'string' || value.length > Math.min(MAX_SAFE_HOOK_STRING_LENGTH, schema.maxLength ?? MAX_SAFE_HOOK_STRING_LENGTH)) return INVALID_EXTENSION_HOOK_PAYLOAD;
        if (schema.values && !schema.values.includes(value)) return INVALID_EXTENSION_HOOK_PAYLOAD;
        return value;
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value) || (schema.integer && !Number.isInteger(value))) return INVALID_EXTENSION_HOOK_PAYLOAD;
        return value;
      case 'boolean': return typeof value === 'boolean' ? value : INVALID_EXTENSION_HOOK_PAYLOAD;
      case 'null': return value === null ? null : INVALID_EXTENSION_HOOK_PAYLOAD;
      case 'array': {
        if (!Array.isArray(value) || value.length > Math.min(state.maxArrayItems, schema.maxItems ?? state.maxArrayItems)) return INVALID_EXTENSION_HOOK_PAYLOAD;
        if (Reflect.ownKeys(value).length !== value.length + 1 || Object.keys(value).length !== value.length) return INVALID_EXTENSION_HOOK_PAYLOAD;
        if (state.seen.has(value)) return INVALID_EXTENSION_HOOK_PAYLOAD;
        state.seen.add(value);
        const result: unknown[] = [];
        for (const item of value) {
          const cloned = this.cloneNode(item, schema.items, state, depth + 1);
          if (cloned === INVALID_EXTENSION_HOOK_PAYLOAD) return INVALID_EXTENSION_HOOK_PAYLOAD;
          result.push(cloned);
        }
        state.seen.delete(value);
        return result;
      }
      case 'object': return this.cloneObject(value, schema.fields, state, depth + 1);
      default: return INVALID_EXTENSION_HOOK_PAYLOAD;
    }
  }

  private isPlainObject(value: object): boolean {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  }

  private readOwnDataProperties(value: object): Record<string, unknown> | typeof INVALID_EXTENSION_HOOK_PAYLOAD {
    if (Reflect.ownKeys(value).some(key => typeof key !== 'string' || key === '__proto__' || key === 'constructor' || key === 'prototype')) return INVALID_EXTENSION_HOOK_PAYLOAD;
    const result: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value) as string[]) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return INVALID_EXTENSION_HOOK_PAYLOAD;
      result[key] = descriptor.value;
    }
    return result;
  }
}

/** Revalidate a hook payload at the structured-function boundary using the trusted host schema. */
export function isValidExtensionHookPayload(value: unknown, schema: ExtensionHookPayloadSchema): boolean {
  return new ExtensionHookPayloadValidator().project(value, schema) !== INVALID_EXTENSION_HOOK_PAYLOAD;
}
