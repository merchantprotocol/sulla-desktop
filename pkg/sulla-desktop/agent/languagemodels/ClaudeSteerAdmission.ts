// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatMessage } from './BaseLanguageModel';
import { isSystemSteer } from '../utils/steerChannel';

/**
 * Decides when a steer may be written into a running Claude Code turn.
 *
 * Claude folds a stdin message into the current turn only at a tool boundary.
 * A message written while Claude is writing its final answer becomes a
 * follow-up model turn inside the same reply stream: the real answer is
 * demoted to an interim bubble and the follow-up must close with a second
 * full reply. A human "Send now" is a real follow-up and is always written.
 * A system input (sub-agent decision or result, orchestrator or agent-inbox
 * message) is written only while a tool is running, so Claude reads it
 * before it answers. Otherwise it stays pending and the graph delivers it
 * after this turn as its own model call.
 */
export class ClaudeSteerAdmission {
  constructor(private readonly toolsInFlight: () => number) {}

  admits(message: ChatMessage): boolean {
    return !isSystemSteer(message) || this.toolsInFlight() > 0;
  }
}
