// SPDX-License-Identifier: GPL-2.0-or-later
// Command contracts for the guest operations that need root: only the `sulla-runtime` subprocess is faked.
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ClaudeCodeService } from '../../../languagemodels/ClaudeCodeService';
import { AgentContainerClaudeCliShim } from '../../../services/AgentContainerClaudeCliShim';
import { AgentContainerExecArgs } from '../../../services/AgentContainerExecTarget';
import { ContainerProviderFileTransport } from '../../../services/ContainerProviderFileTransport';
import { GUEST_PROVIDER_FILES_ROOT } from '../../../services/GuestRuntimeTransport';

const edges = vi.hoisted(() => ({ execFile: vi.fn(), calls: [] as string[][] }));
vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test', getPath: () => '/tmp', isPackaged: false, on: () => {} } } }));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), execFile: edges.execFile }));

const parent = `${ GUEST_PROVIDER_FILES_ROOT }/ws-acme--widgets`;
const owner = { uid: 10_001, gid: 1000 };

beforeEach(() => {
  edges.calls.length = 0;
  edges.execFile.mockImplementation((_bin: string, argv: string[], _opts: unknown, done: (e: null, out: string, err: string) => void) => {
    const args = argv.slice(argv.indexOf('--') + 1);
    edges.calls.push(args);
    let out = '';
    if (args.join(' ').includes('id -u')) out = '1000\n1000';
    if (args.includes('sulla-guest-mkdir')) out = `${ parent }/session-abc`;
    if (args.some(a => a.includes('realpath'))) out ||= args.at(-1)!;
    queueMicrotask(() => done(null, out, ''));
    return { stdin: new PassThrough() };
  });
});

const writes = () => edges.calls.filter(a => a.includes('sulla-guest-write'));
/** `<shell script> sulla-guest-write <target> <octal mode> <nonce> <root> [uid gid]`. */
const writeDetails = (args: string[]) => {
  const at = args.indexOf('sulla-guest-write');
  return { asRoot: args[0] === 'sudo', mode: args[at + 2], owner: args.slice(at + 5) };
};

describe('provider files in a shared workspace', () => {
  // Story: one agent can never read another agent's MCP token, prompt or attachments
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922)
  // Catches: shared-session provider files world/group readable or left owned by the common user
  it('writes every file owner-read-only for the session and removes it as root', async() => {
    const files = await ContainerProviderFileTransport.create(parent, { containerParent: '/run/sulla-provider-files-ws', owner });
    const mkdir = edges.calls.find(a => a.includes('sulla-guest-mkdir'))!;
    expect(mkdir.slice(-2)).toEqual(['10001', '1000']);
    const context = {} as any;
    const config = await files.write({ context, purpose: 'mcp-config', suggestedName: 'mcp-config.json', data: '{}', mode: 0o600 });
    await files.write({ context, purpose: 'system-prompt', suggestedName: 'p.md', data: 'p', mode: 0o644 });

    expect(writes().map(writeDetails)).toEqual([
      { asRoot: true, mode: '400', owner: ['10001', '1000'] },
      { asRoot: true, mode: '400', owner: ['10001', '1000'] },
    ]);
    edges.calls.length = 0;
    config.dispose();
    await files.dispose();
    const removals = edges.calls.filter(a => a.join(' ').includes('rm -'));
    expect(removals).toHaveLength(2);
    expect(removals.every(a => a[0] === 'sudo')).toBe(true);
  });

  // Story: agents in their own container still get their provider files
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (single-agent containers keep working)
  // Catches: the single-agent container's separate provider uid losing read access
  it('keeps single-agent files readable by the container user, without sudo', async() => {
    const files = await ContainerProviderFileTransport.create(parent);
    await files.write({ context: {} as any, purpose: 'mcp-config', suggestedName: 'mcp-config.json', data: '{}', mode: 0o600 });
    expect(writeDetails(writes()[0])).toEqual({ asRoot: false, mode: '644', owner: [] });
  });
});

describe('MCP config file name', () => {
  // Story: one agent can never use another agent's identity
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922)
  // Catches: the bearer session id appearing in a file path that every agent can see in the process list
  it('never carries the session bearer id into the path', async() => {
    const write = vi.fn(async(_request: any) => ({}));
    await (ClaudeCodeService.prototype as any).writeMcpConfig.call(
      { transportProvider: () => ({ files: { write } }) },
      { id: 'bearer-abc123', url: 'http://mcp.fixture', header: 'Bearer bearer-abc123' }, {},
    );
    const request = write.mock.calls[0][0];
    expect(request.suggestedName).not.toContain('bearer-abc123');
    expect(request.data).toContain('Bearer bearer-abc123');
  });
});

describe('session identity on commands', () => {
  const binding = (user?: string) => ({ podId: 'sulla-wss-job1-0', exec: { container: 'sulla-ws-acme--widgets', workdir: '/w', env: {}, user } }) as any;

  // Story: one agent can never use another agent's identity
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922)
  // Catches: an agent command running as the container default or as root
  it('runs agent commands as the session user and refuses root or names', () => {
    expect(new AgentContainerExecArgs().dockerExecArgs(binding('10001:1000')).slice(0, 3)).toEqual(['-i', '--user', '10001:1000']);
    for (const bad of ['0:0', '0:1000', 'root', '1000', '1000:1000;id']) {
      expect(() => new AgentContainerExecArgs().dockerExecArgs(binding(bad)), bad).toThrow('Invalid exec user');
    }
  });

  // Story: agents' nested `claude` runs keep working, on their own lease
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922)
  // Catches: the launcher or login profile being installed for the wrong user, or unreachable in an owner-only dir
  it('installs the nested CLI launcher and login profile for the session user', async() => {
    const guest = vi.fn(async(_args: string[], _input?: string) => ({ stdout: '', stderr: '' }));
    const shim = new (AgentContainerClaudeCliShim as any)(guest) as AgentContainerClaudeCliShim;
    await shim.install('/dev/shm/sulla-agent-secrets/ws-x/s1', owner);
    expect(guest.mock.calls[0][0].slice(-3)).toEqual(['/dev/shm/sulla-agent-secrets/ws-x/s1', '10001', '1000']);
    await shim.installLoginProfile('sulla-ws-x', '/home/s', '/run/secrets/sulla-ws/s1', owner, owner);
    await shim.installLoginProfile('sulla-agent-x', '/home/sulla', '/run/secrets/sulla-agent', { uid: 1000, gid: 1000 });
    const users = guest.mock.calls.slice(1).map(([args]) => args[args.indexOf('--user') + 1]);
    expect(users).toEqual(['10001:1000', '0:0']);
  });
});
