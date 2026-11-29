// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describeHungTool, LONG_TOOL_CEILING_MS, toolHoldsRunAlive, type RunToolInFlight } from './RunLivenessClock';
import { StateToolsInFlight } from './StateToolsInFlight';

/**
 * Whether a watched sub-agent is inside one of its own tool calls. A tool still
 * running (up to the shared tool ceiling; a human wait always) is the agent
 * working: it counts as activity and its time is not charged to the sub-agent's
 * runtime cap. Past the ceiling the tool is reported as hung.
 */
export class SubAgentToolHold {
  private heldMsTotal = 0;
  private lastTickAt: number;

  constructor(
    private readonly metadata: object,
    startedAt: number,
    private readonly ceilingMs: number = LONG_TOOL_CEILING_MS,
  ) {
    this.lastTickAt = startedAt;
  }

  /** Call once per watchdog tick. Returns true while a tool holds the sub-agent alive. */
  tick(now: number): boolean {
    const holds = toolHoldsRunAlive(this.tool(), now, this.ceilingMs);
    if (holds) this.heldMsTotal += Math.max(0, now - this.lastTickAt);
    this.lastTickAt = now;
    return holds;
  }

  /** Time spent inside tools that were still holding the sub-agent alive. */
  get heldMs(): number { return this.heldMsTotal }

  /** The tool the sub-agent is blocked on, if any. */
  tool(): RunToolInFlight | undefined {
    return StateToolsInFlight.peek(this.metadata)?.blocking();
  }

  /** "tool still running for Xm: name" when a tool is unresolved, else undefined. */
  hungDescription(now: number): string | undefined {
    const tool = this.tool();
    return tool ? describeHungTool(tool, now) : undefined;
  }
}
