// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describeHungTool, isHumanWaitTool, LONG_TOOL_CEILING_MS, type RunToolInFlight } from './RunLivenessClock';
import { StateToolsInFlight } from './StateToolsInFlight';

/** DecisionService.request's default expiry: an approval or question nobody answers ends by then. */
export const DECISION_EXPIRY_MS = 30 * 60_000;
/**
 * The longest a tool whose name looks like a human wait holds a sub-agent. The
 * name is only a pattern match, so the hold is bounded: the decision's expiry
 * plus a margin for the tool to report it.
 */
export const HUMAN_WAIT_HOLD_LIMIT_MS = DECISION_EXPIRY_MS + 5 * 60_000;

/**
 * Whether a watched sub-agent is inside one of its own tool calls. A tool still
 * running (up to the shared tool ceiling; a human wait up to its own limit) is the agent
 * working: it counts as activity and its time is not charged to the sub-agent's
 * runtime cap. Past the ceiling (or, for a human wait, past
 * HUMAN_WAIT_HOLD_LIMIT_MS) the tool is reported as hung.
 */
export class SubAgentToolHold {
  private heldMsTotal = 0;
  private lastTickAt: number;

  constructor(
    private readonly metadata: object,
    startedAt: number,
    private readonly ceilingMs: number = LONG_TOOL_CEILING_MS,
    private readonly humanWaitLimitMs: number = HUMAN_WAIT_HOLD_LIMIT_MS,
  ) {
    this.lastTickAt = startedAt;
  }

  /** Call once per watchdog tick. Returns true while a tool holds the sub-agent alive. */
  tick(now: number): boolean {
    const tool = this.tool();
    const limitMs = tool && isHumanWaitTool(tool.name) ? this.humanWaitLimitMs : this.ceilingMs;
    const holds = tool !== undefined && now - tool.startedAt < limitMs;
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
