// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PlaybookNodeOutput } from './types.js';

/** Loop variables available to `{{loop.*}}` references inside a for-each body. */
export interface LoopTemplateContext {
  index:       number;
  currentItem: { nodeId: string; label: string; result: unknown } | null;
}

/** Everything a `{{...}}` reference can point at. */
export interface TemplateResolutionContext {
  triggerPayload:  unknown;
  nodeOutputs:     Record<string, PlaybookNodeOutput>;
  upstreamOutputs: PlaybookNodeOutput[];
  loopContext?:    LoopTemplateContext;
}

type Lookup = { found: true; value: unknown } | { found: false };

/**
 * Resolves `{{...}}` references in workflow node configuration.
 *
 * Supported references:
 * - `{{trigger}}`, `{{trigger.a.b}}`
 * - `{{<label|id>}}`, `{{<label|id>.result}}`, `{{<label|id>.output}}` (alias)
 * - nested paths `{{<label|id>.result.a.b}}` (also through JSON-encoded strings
 *   and array indexes) and the shorthand `{{<label|id>.a.b}}`
 * - `{{<label|id>.summary}}`: `summary` from the result object (a plain-text
 *   result is returned as-is, since it is its own summary)
 * - `{{<label|id>.threadId}}`, `.label`, `.nodeId`
 * - `{{loop.index}}`, `{{loop.currentItem[.result[.path]|.label|.nodeId]}}`
 *
 * Labels may contain punctuation (`()`, `:`, `/`, `—`, `&`, dots…). Labels
 * match before ids, and the longest matching name wins, so a label like
 * `Step 1.5` still resolves `{{Step 1.5.result}}`.
 *
 * Unknown references are left as their literal `{{...}}` text so a broken
 * template stays visible instead of silently becoming empty. Objects render
 * as JSON text; null/undefined render as an empty string.
 */
export class TemplateResolver {
  private static readonly PLACEHOLDER = /\{\{([^{}]+?)\}\}/g;
  private static readonly RESULT_FIELDS = new Set(['result', 'output']);

  /** Resolve every reference in `template`. Non-string input is returned unchanged as text. */
  resolve(template: string, context: TemplateResolutionContext): string {
    if (typeof template !== 'string') return this.render(template);

    return template.replace(TemplateResolver.PLACEHOLDER, (literal: string, expression: string) => {
      const lookup = this.lookup(expression.trim(), context);

      return lookup.found ? this.render(lookup.value) : literal;
    });
  }

  /** Interpolate string leaves while preserving JSON argument types (booleans, numbers, nested objects). */
  resolveValue(value: unknown, context: TemplateResolutionContext): unknown {
    if (typeof value === 'string') return this.resolve(value, context);
    if (Array.isArray(value)) return value.map(item => this.resolveValue(item, context));
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.resolveValue(item, context)]));
    }

    return value;
  }

  /** Render a resolved value as template text. */
  render(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value === undefined || value === null) return '';
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    try {
      return JSON.stringify(value) ?? '';
    } catch {
      return String(value);
    }
  }

  private lookup(expression: string, context: TemplateResolutionContext): Lookup {
    if (!expression) return { found: false };
    const rawSegments = expression.split('.');
    const segments = rawSegments.map(segment => segment.trim());

    if (segments[0] === 'trigger') {
      const path = segments.slice(1);
      // {{trigger.result.x}} and {{trigger.x}} both read from the trigger payload.
      return this.readPath(context.triggerPayload, TemplateResolver.RESULT_FIELDS.has(path[0]) ? path.slice(1) : path);
    }
    if (segments[0] === 'loop' && context.loopContext) {
      return this.lookupLoop(segments.slice(1), context.loopContext);
    }

    const reference = this.findOutput(rawSegments, context);
    if (!reference) return { found: false };

    return this.lookupField(reference.output, reference.path);
  }

  private lookupLoop(path: string[], loop: LoopTemplateContext): Lookup {
    const [field, ...rest] = path;
    if (field === 'index' && rest.length === 0) return { found: true, value: loop.index };
    if (field !== 'currentItem' || !loop.currentItem) return { found: false };

    const [subField, ...subPath] = rest;
    if (!subField) return { found: true, value: loop.currentItem.result };
    if (TemplateResolver.RESULT_FIELDS.has(subField)) return this.readPath(loop.currentItem.result, subPath);
    if (subField === 'label' && subPath.length === 0) return { found: true, value: loop.currentItem.label };
    if (subField === 'nodeId' && subPath.length === 0) return { found: true, value: loop.currentItem.nodeId };

    return { found: false };
  }

  private lookupField(output: PlaybookNodeOutput, path: string[]): Lookup {
    const [field, ...rest] = path;
    if (field === undefined) return { found: true, value: output.result };
    if (TemplateResolver.RESULT_FIELDS.has(field)) return this.readPath(output.result, rest);
    if (rest.length === 0) {
      if (field === 'threadId') return { found: true, value: output.threadId ?? '' };
      if (field === 'label') return { found: true, value: output.label };
      if (field === 'nodeId') return { found: true, value: output.nodeId };
    }
    if (field === 'summary') return this.lookupSummary(output.result, rest);

    // Shorthand: {{node.a.b}} reads a.b from the node's result.
    return this.readPath(output.result, path);
  }

  private lookupSummary(result: unknown, rest: string[]): Lookup {
    const fromObject = this.readPath(result, ['summary', ...rest]);
    if (fromObject.found) return fromObject;
    if (rest.length === 0 && typeof result === 'string' && this.parseJson(result) === undefined && result.trim()) {
      return { found: true, value: result };
    }

    return { found: false };
  }

  /**
   * Split the raw (untrimmed) `segments` into the longest node name that exists plus the remaining
   * path. Exact labels win over ids; the upstream outputs win over older ones.
   */
  private findOutput(segments: string[], context: TemplateResolutionContext): { output: PlaybookNodeOutput; path: string[] } | undefined {
    const candidates = [...context.upstreamOutputs, ...Object.values(context.nodeOutputs)];

    for (const key of ['label', 'nodeId'] as const) {
      for (let end = segments.length; end > 0; end--) {
        const name = segments.slice(0, end).join('.').trim();
        const output = candidates.find(candidate => typeof candidate[key] === 'string' && candidate[key].trim() === name);
        if (output) return { output, path: segments.slice(end).map(segment => segment.trim()) };
      }
    }

    return undefined;
  }

  private readPath(value: unknown, path: string[]): Lookup {
    let current: unknown = value;
    for (const segment of path) {
      if (typeof current === 'string') current = this.parseJson(current);
      if (Array.isArray(current) && /^\d+$/.test(segment)) {
        const index = Number(segment);
        if (index >= current.length) return { found: false };
        current = current[index];
        continue;
      }
      if (current === null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, segment)) {
        return { found: false };
      }
      current = (current as Record<string, unknown>)[segment];
    }

    return { found: true, value: current };
  }

  private parseJson(text: string): unknown {
    const trimmed = text.trim();
    if (!/^[[{]/.test(trimmed)) return undefined;
    try {
      return JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
}
