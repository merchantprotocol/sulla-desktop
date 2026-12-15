// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Jonathon sees the chat he had open as soon as Sulla starts (2026-12-15).
// Wiring guard: AgentRouter.vue is too large to mount in a unit spec, so this reads its source.
// On 663802c6 the shell sent chrome-ready only after systemReady && !startupOverlayVisible, and
// it hid the active internal tab whenever the startup overlay was up. Both kept the restored
// chat blank until backends finished (+21.5 s). Behaviour of the gate itself lives in
// pages/agent/ShellTabRevealGate.spec.ts.

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

class AgentRouterSource {
  readonly text = readFileSync(path.join(__dirname, 'AgentRouter.vue'), 'utf8');

  /** The full `watch(...)` statement whose source list contains `chromePainted`. */
  chromePaintedWatch(): string {
    const start = this.text.search(/watch\(\s*\[[^\]]*chromePainted/);
    if (start < 0) return '';
    const end = this.text.indexOf('{ immediate: true }', start);
    return this.text.slice(start, end < 0 ? undefined : end);
  }

  shellOverlayComputed(): string {
    return /const shellOverlayVisible = computed\(([^\n]*)\);/.exec(this.text)?.[1] ?? '';
  }
}

describe('AgentRouter tab reveal wiring', () => {
  const source = new AgentRouterSource();

  it('feeds the reveal gate from paint, shutdown and vault only — never backend readiness or the startup overlay', () => {
    // risk: blank chat pane at launch while backends start (the 663802c6 cause)
    const watcher = source.chromePaintedWatch();
    const deps = /watch\(\s*\[([^\]]*)\]/.exec(watcher)?.[1] ?? '';

    expect(deps).toContain('chromePainted');
    expect(deps).toContain('shutdownMode');
    expect(deps).toContain('vaultUnlockVisible');
    expect(deps).not.toContain('systemReady');
    expect(deps).not.toContain('startupOverlayVisible');
    expect(watcher).toContain('.update(');
    expect(source.text).toContain('new ShellTabRevealGate(');
  });

  it('does not hide the active internal tab for the startup overlay or the vault prompt', () => {
    // risk: restored chat setVisible(false) for the whole backend startup; vault case is owned by the gate
    const computed = source.shellOverlayComputed();

    expect(computed).not.toBe('');
    expect(computed).not.toContain('startupOverlayVisible');
    expect(computed).not.toContain('vaultUnlockVisible');
  });
});
