// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { SafeToolLabel } from './TurnTiming';

export type ToolStepProvider = 'codex' | 'claude' | 'api' | 'native';
export type ToolStepSource = 'native' | 'codex_cli' | 'claude_cli' | 'mcp';
export type ToolStepCommandPhase = 'tool_call' | 'tool_result';

export interface ToolStepMetadata {
  stepId: string;
  runId: string;
  provider: ToolStepProvider;
  source: ToolStepSource;
  safeLabel: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  ok?: boolean;
}

export interface ToolStepCallEvent {
  phase: 'tool_call';
  toolRunId: string;
  toolName: string;
  args: unknown;
  kind?: string;
  step: ToolStepMetadata;
}

export interface ToolStepResultEvent {
  phase: 'tool_result';
  toolRunId: string;
  success: boolean;
  error?: string;
  result?: unknown;
  step: Required<Pick<ToolStepMetadata, 'stepId' | 'endedAt' | 'durationMs' | 'ok'>>;
}

export interface ToolStepEventEmitter {
  emitCall(event: ToolStepCallEvent): boolean | Promise<boolean>;
  emitResult(event: ToolStepResultEvent): boolean | Promise<boolean>;
}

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
  emitter: ToolStepEventEmitter;
  signal?: AbortSignal;
  createStepId?: () => string;
}

export interface StartToolStepInput {
  toolRunId: string;
  toolName: string;
  args?: unknown;
  kind?: string;
  source: ToolStepSource;
  provider?: ToolStepProvider;
  /** The executable string for shell tools; named tools use toolName. */
  command?: string;
}

interface OpenToolStep {
  call: ToolStepCallEvent;
  emitted: Promise<boolean>;
}

/** One run-scoped source of step IDs, labels, timestamps, events and timing. */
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
      const server = typeof item?.server === 'string' && item.server ? `${ item.server }/` : '';
      const tool = typeof item?.tool === 'string' && item.tool ? item.tool : kind;
      return this.safeLabelForName(`${ server }${ tool }`);
    }
    return this.safeLabelForName(kind);
  }

  /** Records the call before emission so an immediate result can be paired safely. */
  startToolStep(input: StartToolStepInput): Promise<boolean> {
    if (this.aborted) return Promise.resolve(false);
    const existing = this.openSteps.get(input.toolRunId);
    if (existing) return existing.emitted;
    if (this.completedToolRuns.has(input.toolRunId)) return Promise.resolve(false);

    const startedAt = this.options.clock.now();
    const command = input.command ?? this.commandFor(input.toolName, input.args, input.source);
    const safeLabel = command === undefined
      ? ToolStepRecorder.safeLabelForName(input.toolName)
      : ToolStepRecorder.safeLabelForCommand(command);
    const step: ToolStepMetadata = {
      stepId: this.createStepId(),
      runId: this.options.runId,
      provider: input.provider ?? this.options.provider,
      source: input.source,
      safeLabel,
      startedAt,
    };
    const call: ToolStepCallEvent = {
      phase: 'tool_call', toolRunId: input.toolRunId, toolName: input.toolName,
      args: input.args ?? {}, ...(input.kind ? { kind: input.kind } : {}), step,
    };

    this.options.timing?.beginToolStep(step.stepId, step.safeLabel, step.source, startedAt);
    const emitted = Promise.resolve().then(() => this.options.emitter.emitCall(call)).then(Boolean).catch(() => false);
    this.openSteps.set(input.toolRunId, { call, emitted });
    return emitted;
  }

  /** Completes exactly one open step using a single timestamp for both outputs. */
  async finishToolStep(toolRunId: string, ok: boolean, error?: string, result?: unknown): Promise<boolean> {
    const open = this.openSteps.get(toolRunId);
    if (!open) return false;
    this.openSteps.delete(toolRunId);
    this.completedToolRuns.add(toolRunId);

    const endedAt = this.options.clock.now();
    const durationMs = Math.max(0, endedAt - open.call.step.startedAt);
    this.options.timing?.endToolStep(open.call.step.stepId, ok, endedAt);
    await open.emitted;
    try {
      return Boolean(await this.options.emitter.emitResult({
        phase: 'tool_result', toolRunId, success: ok,
        ...(error !== undefined ? { error } : {}), ...(result !== undefined ? { result } : {}),
        step: { stepId: open.call.step.stepId, endedAt, durationMs, ok },
      }));
    } catch {
      return false;
    }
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
    this.options.timing?.addReasoning(durationMs);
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
    await Promise.all(pending.map(toolRunId => this.finishToolStep(toolRunId, false, 'interrupted')));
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
      const toolName = this.codexToolName(item, kind);
      return this.startToolStep({
        toolRunId, toolName, source: toolSource, provider: 'codex',
        args: this.codexInput(item, kind),
        ...(kind === 'command_execution' ? { command: typeof item.command === 'string' ? item.command : 'shell' } : {}),
        kind: 'provider',
      });
    }
    if (eventType === 'item.completed') {
      const failed = item?.status === 'failed' || item?.status === 'error' || item?.error !== undefined ||
        (typeof item?.exit_code === 'number' && item.exit_code !== 0);
      const result = item?.aggregated_output ?? item?.output ?? item?.result ?? item?.changes;
      const error = typeof item?.error === 'string' ? item.error : (failed && typeof item?.stderr === 'string' ? item.stderr : undefined);
      return this.finishToolStep(toolRunId, !failed, error, result);
    }
    return false;
  }

  async recordClaudeToolStart(toolRunId: string, toolName: string, input: unknown): Promise<boolean> {
    const scopedId = `${ this.options.runId }-${ this.recorderId }-${ toolRunId }`;
    const source: ToolStepSource = toolName.startsWith('mcp__') ? 'mcp' : 'claude_cli';
    const command = toolName === 'Bash'
      ? input && typeof input === 'object' && typeof (input as any).command === 'string' ? (input as any).command as string : ''
      : undefined;
    return this.startToolStep({ toolRunId: scopedId, toolName, args: input, source, provider: 'claude', ...(command !== undefined ? { command } : {}), kind: 'provider' });
  }

  async recordClaudeToolResult(toolRunId: string, result: unknown, isError: boolean): Promise<boolean> {
    const scopedId = `${ this.options.runId }-${ this.recorderId }-${ toolRunId }`;
    const error = isError ? (typeof result === 'string' ? result : JSON.stringify(result) ?? String(result)) : undefined;
    return this.finishToolStep(scopedId, !isError, error, isError ? undefined : result);
  }

  private commandFor(toolName: string, args: unknown, source: ToolStepSource): string | undefined {
    if (source === 'mcp' || !args || typeof args !== 'object') return undefined;
    if (!['bash', 'command_execution', 'exec', 'shell', 'run_command'].includes(toolName.toLowerCase())) return undefined;
    const command = (args as any).command;
    return typeof command === 'string' ? command : 'shell';
  }

  private codexToolName(item: any, kind: string): string {
    if (kind === 'mcp_tool_call') {
      const server = typeof item.server === 'string' && item.server ? `${ item.server }/` : '';
      return `${ server }${ typeof item.tool === 'string' && item.tool ? item.tool : kind }`;
    }
    return kind;
  }

  private codexInput(item: any, kind: string): unknown {
    if (kind === 'command_execution') return { command: item.command, cwd: item.cwd };
    if (kind === 'mcp_tool_call') return item.arguments ?? item.input ?? {};
    if (kind === 'web_search') return { query: item.query };
    return { changes: item.changes };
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
