// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface CodexToolEvent {
  toolUseId:   string;
  toolName:    string;
  input?:      unknown;
  result?:     unknown;
  error?:      string;
  resultChars: number;
  isError?:    boolean;
}

/** Converts completed Codex JSON items into complete tool transcript events. */
export class CodexToolEventEmitter {
  emit(eventType: string, item: any, callback?: (event: CodexToolEvent) => void): void {
    if (eventType !== 'item.completed' || !callback) return;
    const event = this.eventForItem(item);
    if (!event) return;
    try { callback(event) } catch { /* provider callbacks are best-effort */ }
  }

  /** The call event for a started Codex item: the same name and input its completion reports. */
  started(item: any): Pick<CodexToolEvent, 'toolUseId' | 'toolName' | 'input'> | null {
    const event = this.eventForItem(item);
    return event && { toolUseId: event.toolUseId, toolName: event.toolName, input: event.input };
  }

  private eventForItem(item: any): CodexToolEvent | null {
    const kind = item?.item_type ?? item?.type;
    const toolUseId = item?.id ?? item?.call_id;
    if (typeof toolUseId !== 'string' || !toolUseId) return null;

    const result = item?.result ?? item?.output;
    const itemError = this.errorText(item?.error);
    const failed = item?.status === 'failed' || item?.status === 'error' || itemError !== undefined ||
      (kind === 'mcp_tool_call' && this.isMcpErrorResult(result)) ||
      (typeof item?.exit_code === 'number' && item.exit_code !== 0);

    switch (kind) {
    case 'command_execution': {
      const commandResult = item.aggregated_output ?? (item.stdout !== undefined && item.stderr !== undefined
        ? { stdout: item.stdout, stderr: item.stderr } : item.output ?? item.stderr ?? item.stdout);
      return {
        toolUseId,
        toolName:    'command_execution',
        input:       { command: item.command, cwd: item.cwd },
        result:      commandResult,
        error:       itemError ?? (failed && typeof item.stderr === 'string' ? item.stderr : undefined),
        resultChars: this.serializedLength(commandResult),
        isError:     failed || (typeof item.exit_code === 'number' && item.exit_code !== 0) || undefined,
      };
    }
    case 'mcp_tool_call': {
      const server = typeof item.server === 'string' && item.server ? `${ item.server }/` : '';
      const tool = typeof item.tool === 'string' && item.tool ? item.tool : 'mcp_tool_call';
      return {
        toolUseId,
        toolName:    `${ server }${ tool }`,
        input:       item.arguments ?? item.input,
        result,
        error:       itemError ?? (failed && result !== undefined && result !== null ? this.toText(result) : undefined),
        resultChars: this.serializedLength(result ?? item.error),
        isError:     failed || undefined,
      };
    }
    case 'web_search': {
      const searchResult = item.result ?? item.output;
      return {
        toolUseId,
        toolName:    'web_search',
        input:       { query: item.query },
        result:      searchResult,
        error:       itemError ?? (failed && searchResult !== undefined && searchResult !== null ? this.toText(searchResult) : undefined),
        resultChars: this.serializedLength(searchResult),
        isError:     failed || undefined,
      };
    }
    case 'file_change': {
      const changeResult = item.changes ?? item.output ?? item.result;
      return {
        toolUseId,
        toolName:    'file_change',
        input:       { changes: item.changes },
        result:      changeResult,
        error:       itemError ?? (failed && changeResult !== undefined && changeResult !== null ? this.toText(changeResult) : undefined),
        resultChars: this.serializedLength(changeResult),
        isError:     failed || undefined,
      };
    }
    default:
      return null;
    }
  }

  private toText(value: unknown): string {
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value, null, 2) ?? String(value) }
    catch { return String(value) }
  }

  private errorText(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const message = (value as Record<string, unknown>).message;
      if (typeof message === 'string' && message) return message;
    }
    return this.toText(value);
  }

  private isMcpErrorResult(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const result = value as Record<string, unknown>;
    return result.isError === true || result.is_error === true;
  }

  private serializedLength(value: unknown): number {
    if (typeof value === 'string') return value.length;
    if (value === undefined || value === null) return 0;
    try { return JSON.stringify(value).length }
    catch { return String(value).length }
  }
}
