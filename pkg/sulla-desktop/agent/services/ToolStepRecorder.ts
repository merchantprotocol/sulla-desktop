// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { SafeToolLabel } from './TurnTiming';

export type ToolStepProvider = 'codex' | 'claude' | 'api' | 'native';
export type ToolStepSource = 'native' | 'codex_cli' | 'claude_cli' | 'mcp';

/** The T1 sink accepts absolute timestamps so chat and perf use the same sample. */
export interface ToolStepTimingSink {
  beginToolStep(stepId: string, safeLabel: string, source: ToolStepSource, startedAtMs?: number): void;
  endToolStep(stepId: string, ok: boolean, endedAtMs?: number): void;
  addReasoning(durationMs: number): void;
}

export interface ToolStepRecorderOptions {
  runId: string;
  provider: ToolStepProvider;
  clock: { now(): number };
  timing?: ToolStepTimingSink | null;
  signal?: AbortSignal;
  createStepId?: () => string;
}

export interface StartToolStepInput {
  toolRunId: string;
  toolName: string;
  args?: unknown;
  source: ToolStepSource;
  /** The executable string for shell tools; named tools use toolName. */
  command?: string;
}

interface OpenToolStep {
  stepId: string;
}

/** One run-scoped source of safe labels, timestamps and timing. */
export class ToolStepRecorder {
  private readonly openSteps = new Map<string, OpenToolStep>();
  private readonly completedToolRuns = new Set<string>();
  private readonly reasoningStarts = new Map<string, number>();
  private readonly createStepId: () => string;
  private readonly recorderId: string;
  private readonly onAbort: () => void;
  private aborted = false;

  constructor(private readonly options: ToolStepRecorderOptions) {
    this.createStepId = options.createStepId ?? randomUUID;
    this.recorderId = randomUUID();
    this.onAbort = () => { this.aborted = true; void this.closeOpenSteps() };
    if (options.signal?.aborted) this.onAbort();
    else options.signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  /** The recorder attached to thread metadata for this run and provider, if any. */
  static attachedTo(metadata: object, runId: string, provider: ToolStepProvider): ToolStepRecorder | null {
    const recorder = (metadata as { toolStepRecorder?: unknown }).toolStepRecorder;
    return recorder instanceof ToolStepRecorder && recorder.runId === runId && recorder.provider === provider ? recorder : null;
  }

  /**
   * Attaches this recorder to thread metadata without making it part of the
   * serializable state. Thread state is structured-cloned and JSON-checkpointed;
   * the recorder holds functions (clock, abort handler) that cannot be cloned,
   * so it is non-enumerable, like `__turnTiming`.
   */
  attachTo(metadata: object): this {
    Object.defineProperty(metadata, 'toolStepRecorder', { value: this, configurable: true, enumerable: false, writable: true });
    return this;
  }

  get runId(): string { return this.options.runId }
  get provider(): ToolStepProvider { return this.options.provider }

  static safeLabelForName(name: string): string {
    if (name.startsWith('sulla/')) return SafeToolLabel.from(`sulla ${ name.slice('sulla/'.length) }`);
    const namedTool = name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2)
      : name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : name;
    return SafeToolLabel.from(namedTool);
  }

  static safeLabelForCommand(command: string): string {
    return SafeToolLabel.from(this.isAmbiguousShellCommand(command) ? 'shell' : command);
  }

  static safeLabelForCodexItem(item: any, kind: string): string {
    if (kind === 'command_execution') return typeof item?.command === 'string' ? this.safeLabelForCommand(item.command) : this.safeLabelForCommand('');
    if (kind === 'mcp_tool_call') {
      const tool = typeof item?.tool === 'string' && item.tool ? item.tool : kind;
      // Never persist the provider/server identifier; only the safe tool label
      // belongs in timing telemetry.
      return this.safeLabelForName(tool);
    }
    return this.safeLabelForName(kind);
  }

  /** Records only the safe label and timestamp; tool payloads stay out of timing telemetry. */
  startToolStep(input: StartToolStepInput): boolean {
    if (this.aborted) return false;
    const existing = this.openSteps.get(input.toolRunId);
    if (existing) return false;
    if (this.completedToolRuns.has(input.toolRunId)) return false;

    const startedAt = this.options.clock.now();
    const command = input.command ?? this.commandFor(input.toolName, input.args, input.source);
    const safeLabel = command === undefined
      ? ToolStepRecorder.safeLabelForName(input.toolName)
      : ToolStepRecorder.safeLabelForCommand(command);
    const stepId = this.createStepId();
    try { this.options.timing?.beginToolStep(stepId, safeLabel, input.source, startedAt) } catch { /* fail open; timing is observational */ }
    this.openSteps.set(input.toolRunId, { stepId });
    return true;
  }

  /** Completes exactly one open timing step without retaining tool output or error text. */
  finishToolStep(toolRunId: string, ok: boolean): boolean {
    const open = this.openSteps.get(toolRunId);
    if (!open) return false;
    this.openSteps.delete(toolRunId);
    this.completedToolRuns.add(toolRunId);

    const endedAt = this.options.clock.now();
    try { this.options.timing?.endToolStep(open.stepId, ok, endedAt) } catch { /* fail open; timing is observational */ }
    return true;
  }

  startReasoningSpan(spanId: string): void {
    if (!spanId || this.reasoningStarts.has(spanId)) return;
    this.reasoningStarts.set(spanId, this.options.clock.now());
  }

  finishReasoningSpan(spanId: string): number | null {
    const startedAt = this.reasoningStarts.get(spanId);
    if (startedAt === undefined) return null;
    this.reasoningStarts.delete(spanId);
    const durationMs = Math.max(0, this.options.clock.now() - startedAt);
    try { this.options.timing?.addReasoning(durationMs) } catch { /* fail open; timing is observational */ }
    return durationMs;
  }

  hasOpenToolStep(toolRunId: string): boolean {
    return this.openSteps.has(toolRunId);
  }

  hasCompletedToolStep(toolRunId: string): boolean {
    return this.completedToolRuns.has(toolRunId);
  }

  /** A terminated process may never produce item.completed/tool_result. */
  async closeOpenSteps(): Promise<void> {
    const pending = [...this.openSteps.keys()];
    for (const spanId of [...this.reasoningStarts.keys()]) this.finishReasoningSpan(spanId);
    for (const toolRunId of pending) this.finishToolStep(toolRunId, false);
  }

  /** Normalizes the Codex JSON event path used by AgentContainerLauncher. */
  async recordCodexItem(eventType: string, item: any): Promise<boolean> {
    const kind = item?.item_type ?? item?.type;
    const providerItemId = typeof item?.id === 'string' ? item.id : typeof item?.call_id === 'string' ? item.call_id : '';
    if (!providerItemId) return false;
    if (kind === 'reasoning') {
      if (eventType === 'item.started') this.startReasoningSpan(providerItemId);
      else if (eventType === 'item.completed') this.finishReasoningSpan(providerItemId);
      return true;
    }
    const toolRunId = `${ this.options.runId }-${ this.recorderId }-${ providerItemId }`;

    const toolSource: ToolStepSource = kind === 'mcp_tool_call' ? 'mcp' : 'codex_cli';
    if (eventType === 'item.started') {
      if (!['command_execution', 'mcp_tool_call', 'web_search', 'file_change'].includes(kind)) return false;
      const toolName = ToolStepRecorder.safeLabelForCodexItem(item, kind);
      return this.startToolStep({
        toolRunId, toolName, source: toolSource,
        ...(kind === 'command_execution' ? { command: typeof item.command === 'string' ? item.command : 'shell' } : {}),
      });
    }
    if (eventType === 'item.completed') {
      const failed = item?.status === 'failed' || item?.status === 'error' || item?.error !== undefined ||
        (typeof item?.exit_code === 'number' && item.exit_code !== 0);
      return this.finishToolStep(toolRunId, !failed);
    }
    return false;
  }

  async recordClaudeToolStart(toolRunId: string, toolName: string, input: unknown): Promise<boolean> {
    const scopedId = `${ this.options.runId }-${ this.recorderId }-${ toolRunId }`;
    const source: ToolStepSource = toolName.startsWith('mcp__') ? 'mcp' : 'claude_cli';
    const command = toolName === 'Bash'
      ? input && typeof input === 'object' && typeof (input as any).command === 'string' ? (input as any).command as string : ''
      : undefined;
    return this.startToolStep({ toolRunId: scopedId, toolName, args: input, source, ...(command !== undefined ? { command } : {}) });
  }

  recordClaudeToolResult(toolRunId: string, isError: boolean): boolean {
    const scopedId = `${ this.options.runId }-${ this.recorderId }-${ toolRunId }`;
    return this.finishToolStep(scopedId, !isError);
  }

  private commandFor(toolName: string, args: unknown, source: ToolStepSource): string | undefined {
    if (source === 'mcp' || !args || typeof args !== 'object') return undefined;
    if (!['bash', 'command_execution', 'exec', 'shell', 'run_command'].includes(toolName.toLowerCase())) return undefined;
    const command = (args as any).command;
    return typeof command === 'string' ? command : 'shell';
  }

  private static isAmbiguousShellCommand(command: string): boolean {
    const trimmed = command.trim();
    if (!trimmed) return true;
    const first = trimmed.split(/\s+/, 1)[0].replace(/^["'`]+|["'`]+$/g, '');
    // An assignment or shell operator makes the first lexical token ambiguous
    // as an executable; never turn that token into a supposedly safe label.
    return /^[A-Za-z_][A-Za-z0-9_]*=/.test(first) || /[|;&<>`\n\r()]/.test(trimmed) || /^\$/.test(first);
  }
}
