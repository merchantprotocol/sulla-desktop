// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from '@codemirror/view';
import type { Range } from '@codemirror/state';

/** Adds log timestamp and severity colours only to visible lines, preserving CodeMirror virtualization. */
export class LogSyntaxLanguage {
  extension() {
    const LanguagePlugin = class {
      decorations:DecorationSet;

      constructor(view:EditorView) {
        this.decorations = this.forViewport(view);
      }

      update(update:ViewUpdate):void {
        if (update.docChanged || update.viewportChanged) this.decorations = this.forViewport(update.view);
      }

      private forViewport(view:EditorView):DecorationSet {
        const document = view.state.doc;
        const ranges:Range<Decoration>[] = [];
        for (const visible of view.visibleRanges) {
          const first = document.lineAt(visible.from).number;
          const last = document.lineAt(visible.to).number;
          for (let number = first; number <= last; number++) {
            const line = document.line(number);
            for (const match of line.text.matchAll(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b|\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g)) {
              const from = line.from + (match.index ?? 0);
              ranges.push(Decoration.mark({ class: 'cm-log-timestamp' }).range(from, from + match[0].length));
            }
            for (const match of line.text.matchAll(/\b(ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE)\b/gi)) {
              const severity = match[0].toUpperCase();
              const colorClass = severity === 'ERROR' ? 'error' : severity === 'WARN' || severity === 'WARNING' ? 'warning' : severity === 'INFO' ? 'info' : 'debug';
              const from = line.from + (match.index ?? 0);
              ranges.push(Decoration.mark({ class: `cm-log-level-${colorClass}` }).range(from, from + match[0].length));
            }
          }
        }
        return Decoration.set(ranges, true);
      }
    };

    return ViewPlugin.fromClass(LanguagePlugin, { decorations: plugin => plugin.decorations });
  }
}
