// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

import { ClaudeAssistantMessageStream, ClaudeCodeService } from '../../../languagemodels/ClaudeCodeService';
import { BaseNode } from '../../../nodes/BaseNode';
import {
  withProviderExecutionTransport,
  type ProviderExecutionTransport,
} from '../../../languagemodels/ProviderExecutionTransport';
import { stripProtocolTags } from '../../../utils/stripProtocolTags';

class FixtureCliProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;

  constructor(lines: readonly string[]) {
    super();
    let openStreams = 2;
    const onStreamEnd = () => {
      if (--openStreams !== 0) return;
      this.exitCode = 0;
      this.emit('exit', 0, null);
      this.emit('close', 0, null);
    };
    this.stdout.once('end', onStreamEnd);
    this.stderr.once('end', onStreamEnd);
    queueMicrotask(() => {
      this.emit('spawn');
      for (const line of lines) this.stdout.write(`${ line }\n`);
      this.stdout.end();
      this.stderr.end();
    });
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killed = true;
    this.signalCode = signal;
    return true;
  }

  unref(): this { return this }
}

async function replayCapturedFixture(
  filename: string,
  callbacks: Record<string, (...args: any[]) => void> = {},
  throughChatStream = false,
): Promise<{ tokens: string[]; text: string }> {
  const fixture = readFileSync(new URL(`./fixtures/${ filename }`, import.meta.url), 'utf8').trim().split('\n');
  const process = new FixtureCliProcess(fixture);
  const configRef = 'synthetic-claude-fixture';
  const transport: ProviderExecutionTransport = {
    runtime: 'container',
    files: { write: async() => ({ path: '/synthetic/system-prompt.md', dispose: () => {} }) },
    context: input => ({
      runtime: 'container',
      provider: input.provider,
      conversationId: input.conversationId,
      auth: { kind: 'broker', opaqueConfigRef: configRef },
      session: {
        opaqueProviderConfigRef: configRef,
        providerConfig: {
          opaqueConfigRef: configRef,
          baseUrl: 'https://fixture.invalid',
          environment: {
            ANTHROPIC_API_KEY: 'synthetic-api-key',
            ANTHROPIC_BASE_URL: 'https://fixture.invalid',
          },
        },
      },
    }),
    spawn: () => process as unknown as ReturnType<ProviderExecutionTransport['spawn']>,
    terminate: () => {},
  };
  const service = new ClaudeCodeService() as any;
  // The test exercises the real NDJSON parser; session/context/usage persistence are external edges.
  service.getSession = async() => undefined;
  service.buildUserMessageContextPrefix = async() => '';
  service.usageRecorder.recordClaude = () => {};
  const tokens: string[] = [];
  const messages = [
    { role: 'system' as const, content: 'Synthetic stream-json test.' },
    { role: 'user' as const, content: 'hi' },
  ];
  const streamCallbacks = {
    ...callbacks,
    onToken: (token: string) => {
      tokens.push(token);
      callbacks.onToken?.(token);
    },
  };
  const response = await withProviderExecutionTransport(transport, () => throughChatStream
    ? service.chatStream(messages, streamCallbacks as any, { conversationId: 'synthetic-thread' })
    : service.runClaude(messages, streamCallbacks, { conversationId: 'synthetic-thread' }));
  return { tokens, text: 'content' in response ? response.content : response.text };
}

function savedAssistantHistory(text: string): string[] {
  const node = Object.create(BaseNode.prototype) as any;
  node.id = 'synthetic-node';
  const state = { metadata: { threadId: 'synthetic-thread' }, messages: [] as { role: string; content: string }[] };
  node.appendResponse(state, text);
  return state.messages.filter(message => message.role === 'assistant').map(message => message.content);
}

describe('ClaudeCodeService assistant message stream reconciliation', () => {
  it('aligns a batched empty text block with its API slot instead of consuming the next streamed block', () => {
    // risk: the text at API index 1 is re-emitted because the empty index-0 slot steals its snapshot.
    const stream = new ClaudeAssistantMessageStream({});
    stream.onStreamEvent('message_start');
    stream.noteText(1, 'Ready.');

    expect(stream.projectAssistantBlocks([
      { type: 'text', text: '' },
      { type: 'text', text: 'Ready.' },
    ])).toEqual([]);
  });

  it('keeps Ready before a trailing separator in the stream and does not replay either block', () => {
    // risk: a text-first response either duplicates Ready or loses its whitespace separator.
    const stream = new ClaudeAssistantMessageStream({});
    const tokens: string[] = [];
    stream.onStreamEvent('message_start');
    stream.noteBlockStart(0);
    stream.noteText(0, 'Ready.');
    tokens.push('Ready.');
    tokens.push(...stream.projectAssistantBlocks([{ type: 'text', text: 'Ready.' }]).flatMap(block => block.type === 'text' ? [block.text] : []));
    stream.noteBlockStart(1);
    stream.noteText(1, '\n\n');
    tokens.push('\n\n');

    expect(stream.projectAssistantBlocks([{ type: 'text', text: '\n\n' }])).toEqual([]);
    expect(tokens.join('')).toBe('Ready.\n\n');
  });

  it('does not re-emit whitespace between tool-use blocks in a full batch', () => {
    // risk: streaming and batch projections disagree about the text block between two tool calls.
    const stream = new ClaudeAssistantMessageStream({});
    stream.onStreamEvent('message_start');
    stream.noteBlockStart(0);
    stream.noteBlockStart(1);
    stream.noteText(1, '\n\n');
    stream.noteBlockStart(2);

    expect(stream.projectAssistantBlocks([
      { type: 'tool_use', name: 'Read', id: 'tool-1' },
      { type: 'text', text: '\n\n' },
      { type: 'tool_use', name: 'Bash', id: 'tool-2' },
    ])).toEqual([
      { type: 'tool_use', name: 'Read', id: 'tool-1' },
      { type: 'tool_use', name: 'Bash', id: 'tool-2' },
    ]);
  });

  it('replays the captured per-block CLI NDJSON without doubling the stored reply or streamed tokens', async() => {
    // Captured with Claude Code 2.1.329 against a loopback Anthropic SSE server; the prepended user replay is synthetic service input.
    // risk: duplicate narration enters textCollected/model history as well as being re-sent to the live bubble.
    const { tokens, text } = await replayCapturedFixture('ClaudeAssistantMessageStream-thinking-text.ndjson');

    expect(tokens.join('')).toBe('Checking the repo now.');
    expect(text).toBe('Checking the repo now.');
  });

  it('keeps a whitespace-only block before a later text snapshot without re-emitting the snapshot', async() => {
    // Claude Code emits no assistant snapshot for the first (whitespace-only) block, so the next snapshot must use its active API index.
    // risk: duplicate narration enters streamed tokens, runClaude().text, and the reply later stored in conversation history.
    const { tokens, text } = await replayCapturedFixture('ClaudeAssistantMessageStream-whitespace-text.ndjson');

    expect(tokens.join('')).toBe('\n\nReady.');
    expect(text).toBe('\n\nReady.');
    expect(text.match(/Ready\./g)).toHaveLength(1);
  });

  it('retracts only an explicitly abandoned api_retry attempt through the saved assistant history', async() => {
    // Captured from Claude Code 2.1.329 against a loopback Anthropic SSE stand-in, using --bare -p and a dummy key.
    // The CLI emitted Ready., message_stop with abandoned_blocks, system/api_retry, then a successful Ready. response.
    let visibleText = '';
    let requestStartText = '';
    const { tokens, text } = await replayCapturedFixture('ClaudeCodeService-api-retry-loopback.ndjson', {
      onModelRequestStart: () => { requestStartText = visibleText; },
      onStreamReset: () => { visibleText = requestStartText; },
      onToken: token => { visibleText += token; },
    }, true);

    expect(tokens.join('')).toBe('Ready.Ready.');
    expect(visibleText).toBe('Ready.');
    expect(text).toBe('Ready.');
    expect(savedAssistantHistory(text)).toEqual(['Ready.']);
  });

  it('preserves identical text from two successful messages without api_retry', async() => {
    const { text } = await replayCapturedFixture('ClaudeCodeService-identical-successful-messages.ndjson');

    expect(text).toBe('Ready.Ready.');
    expect(savedAssistantHistory(text)).toEqual(['Ready.Ready.']);
  });

  it('preserves outer whitespace in durable text history', () => {
    const producerText = '  Ready.  \n';
    expect(stripProtocolTags(producerText)).toBe(producerText);
    expect(savedAssistantHistory(producerText)).toEqual([producerText]);
  });

  it('adds a post-tool paragraph break only when the next block does not supply one', async() => {
    const { tokens, text } = await replayCapturedFixture('ClaudeCodeService-post-tool-own-break.ndjson');

    expect(tokens.join('')).toBe('Before\n\nAfter');
    expect(text).toBe('Before\n\nAfter');
  });
});
