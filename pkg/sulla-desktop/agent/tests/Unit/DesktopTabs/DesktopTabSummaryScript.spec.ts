// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { DesktopTabSummaryScript } from '@pkg/main/desktopTabs/DesktopTabSummaryScript';

describe('desktop tab summary script', () => {
  // Story: reading a tab never leaks passwords, tokens or card numbers to an agent
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: a sensitive input value appearing in the summary, or normal inputs being withheld
  it('withholds password-like values and keeps normal ones', () => {
    document.body.innerHTML = `
      <input type="password" name="pw" value="hunter2">
      <input type="text" name="api_token" value="tok_secret_123">
      <input type="text" name="cardfield" autocomplete="cc-number" value="4111111111111111">
      <input type="text" name="city" value="Portland">`;
    // jsdom has no layout: make every element count as rendered, and polyfill CSS.escape.
    (Element.prototype as any).getClientRects = () => [{}];
    (globalThis as any).CSS ??= { escape: (s: string) => s };
    const script = new DesktopTabSummaryScript();
    const raw = (0, eval)(script.source());
    const summary = script.normalize(raw);
    const byName = (n: string) => summary.inputs[['pw', 'api_token', 'cardfield', 'city'].indexOf(n)];
    for (const n of ['pw', 'api_token', 'cardfield']) {
      expect(byName(n).redacted).toBe(true);
      expect(byName(n).value).toBeUndefined();
    }
    expect(byName('city').value).toBe('Portland');
    expect(JSON.stringify(summary)).not.toMatch(/hunter2|tok_secret_123|4111111111111111/);
  });

  // Story: a huge page cannot flood an agent's context
  // Asked: 2026-12-28 · Source: brief: Tabs T4 (desktop_tabs tools), epic #4703
  // Catches: normalize returning unbounded text
  it('truncates oversized text', () => {
    const script = new DesktopTabSummaryScript(100);
    const out = script.normalize({ title: 't', text: 'x'.repeat(500), headings: [], buttons: [], inputs: [] });
    expect(out.truncated).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(101);
  });
});
