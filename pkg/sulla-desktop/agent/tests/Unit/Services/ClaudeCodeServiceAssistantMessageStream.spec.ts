// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const electron = { app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} };
  return { ...electron, default: electron };
});

// CLI start admission (#3854) is covered by WakeAdmission specs; these turns run on an awake host.
vi.mock('@pkg/main/power/WakeAdmissionRuntime', () => ({ getWakeAdmission: () => ({
  readiness: () => ({ ready: true }),
  onHumanWakeEvidence: () => undefined,
  admitStart: (_request: unknown, start: (signal: AbortSignal) => unknown) => start(new AbortController().signal),
}) }));

import { ClaudeAssistantMessageStream, ClaudeCodeService } from '../../../languagemodels/ClaudeCodeService';
import { BaseNode } from '../../../nodes/BaseNode';
import { OverheardTurnPolicy } from '../../../utils/OverheardTurnPolicy';
import type { CliTranscriptLogger } from '../../../languagemodels/CliTranscriptRecorder';
import type { ConversationEvent } from '../../../services/SullaLogger';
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

class FixtureTranscriptLogger implements CliTranscriptLogger {
  readonly records: Array<{ conversationId: string; event: ConversationEvent }> = [];

  log(conversationId: string, event: ConversationEvent): boolean {
    this.records.push({ conversationId, event });
    return true;
  }
}

async function replayCapturedFixture(
  filename: string,
  callbacks: Record<string, (...args: any[]) => void> = {},
  throughChatStream = false,
): Promise<{ tokens: string[]; text: string; records: FixtureTranscriptLogger['records'] }> {
  const fixture = readFileSync(new URL(`./fixtures/${ filename }`, import.meta.url), 'utf8').trim().split('\n');
  const transcriptLogger = new FixtureTranscriptLogger();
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
    // Construct the process when spawn() is called so its 'spawn' microtask fires
    // after ModelCliStartAdmission attaches process.once('spawn', ...).
    spawn: () => new FixtureCliProcess(fixture) as unknown as ReturnType<ProviderExecutionTransport['spawn']>,
    terminate: () => {},
  };
  const service = new ClaudeCodeService(undefined, undefined, undefined, undefined, undefined, transcriptLogger) as any;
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
  const state = { metadata: {
    agentId: 'fixture-agent', threadId: 'synthetic-thread', conversationId: 'synthetic-thread',
    modelDecisionTask: { jobId: 'fixture-job', taskIndex: 4 },
  } };
  const response = await withProviderExecutionTransport(transport, () => throughChatStream
    ? service.chatStream(messages, streamCallbacks as any, { conversationId: 'synthetic-thread', state })
    : service.runClaude(messages, streamCallbacks, { conversationId: 'synthetic-thread', state }));
  await Promise.resolve();
  return { tokens, text: 'content' in response ? response.content : response.text, records: transcriptLogger.records };
}

function savedAssistantHistory(text: string): string[] {
  const node = Object.create(BaseNode.prototype) as any;
  node.id = 'synthetic-node';
  node.overheardPolicy = new OverheardTurnPolicy();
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

  it('records a Claude stream-json fixture turn in order without storing token deltas', async() => {
    // risk: worker audit logs lose Claude reasoning, tool arguments/results, or the exact prompt sent to the CLI.
    const { text, records } = await replayCapturedFixture('ClaudeCliTranscript-tool-turn.ndjson');
    const transcript = records.map(record => record.event).filter(event => event.type === 'cli_event') as any[];
    const assistantToolCall = transcript.find(event => event.direction === 'stdout' && event.event.type === 'assistant');
    const toolResult = transcript.find(event => event.direction === 'stdout' && event.event.type === 'user' && event.event.message?.content?.[0]?.type === 'tool_result');
    const prompt = transcript.find(event => event.direction === 'prompt');

    expect(text).toBe('All set.');
    expect(transcript.map(event => event.direction)).toEqual([
      'prompt', 'stdout', 'stdout', 'stdout', 'stdout', 'stdout', 'stdout', 'exit',
    ]);
    expect(prompt).toMatchObject({
      provider: 'claude-code', job_id: 'fixture-job', task_index: 4, agent_id: 'fixture-agent',
      event: {
        type: 'prompt', prompt: 'User: hi',
        stdin: '{"type":"user","message":{"role":"user","content":"User: hi"}}\n',
        system_prompt: 'Synthetic stream-json test.',
      },
    });
    expect(assistantToolCall.event.message.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'thinking', thinking: 'Inspecting the fixture.' }),
      expect.objectContaining({ type: 'tool_use', id: 'tool-read-1', input: { file_path: '/repo/README.md' } }),
    ]));
    expect(toolResult.event.message.content[0]).toMatchObject({ tool_use_id: 'tool-read-1', content: 'fixture file contents' });
    expect(transcript.find(event => event.direction === 'stdout' && event.event.type === 'result')?.event.result).toBe('All set.');
    expect(transcript.some(event => event.event.event?.type === 'content_block_delta')).toBe(false);
    expect(transcript.map(event => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(transcript[1].cli_session_id).toBe('claude-fixture-session');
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


describe('Claude Code 2.1.347 launch contract', () => {
  // Story: Jonathon can still launch Claude Code after its CLI is upgraded
  // Asked: 2026-12-14 · Source: Sulla chat and ACCEPTANCE A7
  // Catches: Sulla emitting an obsolete or incomplete streaming argv that the upgraded CLI rejects
  it('builds the supported non-interactive stream-json argument contract', () => {
    const service = new ClaudeCodeService() as any;
    const command = service.buildProviderCommand({
      existingSession: 'synthetic-session',
      mcpConfigPath: '/synthetic/mcp.json',
      disallowedTools: 'AskUserQuestion,TaskCreate',
      scopedSupport: false,
      systemPromptPath: '/synthetic/system.md',
    });
    expect(command.executable).toBe('claude');
    expect(command.env).toMatchObject({ CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' });
    expect(command.args).toEqual([
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--dangerously-skip-permissions', '--disallowedTools', 'AskUserQuestion,TaskCreate',
      '--input-format', 'stream-json', '--replay-user-messages',
      '--settings', expect.any(String), '--resume', 'synthetic-session',
      '--mcp-config', '/synthetic/mcp.json', '--append-system-prompt-file', '/synthetic/system.md',
    ]);
  });
});

describe('Claude Code launch inside the Sulla VM', () => {
  // Story: Claude Code launched in the Sulla VM (which runs as root) is marked as sandboxed, so it accepts
  //        --dangerously-skip-permissions instead of exiting 1 — the memory writers' Claude calls depend on this
  // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043 ("memory writers must succeed")
  // Catches: the guest launch command missing IS_SANDBOX=1, so every VM Claude run dies with "cannot be used with root/sudo"
  it('sets IS_SANDBOX=1 in the guest launch command but not the container argv', () => {
    const service = new ClaudeCodeService() as any;
    const guest: string = service.buildSpawnArgs({
      oauthToken: 'synthetic-token', apiKey: '', mcpConfigPath: null, disallowedTools: '', scopedSupport: false, pidFile: '/tmp/synthetic.pid',
    }).join(' ');
    expect(guest).toMatch(/(^|\s)IS_SANDBOX=1(\s|$)/);
    expect(guest).toContain('--dangerously-skip-permissions');

    const container = service.buildProviderCommand({ mcpConfigPath: null, disallowedTools: '', scopedSupport: false });
    expect(JSON.stringify([container.args, container.env])).not.toContain('IS_SANDBOX');
  });
});
