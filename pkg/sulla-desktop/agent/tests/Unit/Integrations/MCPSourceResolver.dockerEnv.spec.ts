// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  afterEach, beforeEach, describe, expect, it, vi,
} from 'vitest';

const { execFileMock } = vi.hoisted(() => ({
  execFileMock: vi.fn<
    (cmd: string, args: string[], opts: { encoding?: string; timeout?: number; env?: Record<string, string> }, cb: (err: Error | null, stdout: string) => void) => void
  >(),
}));

vi.mock('node:child_process', () => ({
  execFile: execFileMock,
}));
vi.mock('../../../vault-broker', () => ({
  usesContainerVaultAuthority: () => false,
}));
vi.mock('@pkg/utils/paths', () => ({
  default: {
    resources:   '/res',
    integration: '/int',
  },
}));

import { resolveDockerPorts } from '../../../integrations/mcp/MCPSourceResolver';

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'SULLA_RUNTIME_DIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
];

describe('MCPSourceResolver Docker CLI env pinning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  // Story: Jonathon's MCP container port discovery runs docker against Sulla's VM instead of OrbStack or Docker Desktop
  // Asked: 2026-12-19 · Source: epic/pin-extension-docker-context (PR #4338)
  // Catches: MCPSourceResolver execDocker omitting SullaDockerEnvironment pinning or leaking DOCKER_CONTEXT/TLS vars
  it('resolves container port mappings using the pinned Sulla Docker environment on macOS', async() => {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' });
    process.env.SULLA_RUNTIME_DIR = '/tmp/sulla-mcp-rt';
    process.env.DOCKER_CONTEXT = 'orbstack';
    process.env.DOCKER_HOST = 'unix:///Users/tester/.orbstack/run/docker.sock';
    process.env.DOCKER_TLS_VERIFY = '1';
    process.env.DOCKER_CERT_PATH = '/certs';

    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      cb(null, '7391/tcp -> 0.0.0.0:3001\n');
    });

    const ports = await resolveDockerPorts('mcp-gateway');

    expect(ports).toEqual(new Map([[7391, 3001]]));
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = execFileMock.mock.calls[0];

    expect(cmd).toBe('docker');
    expect(args).toEqual(['port', 'mcp-gateway']);
    expect(opts.env?.DOCKER_HOST).toBe('unix:///tmp/sulla-mcp-rt/docker.sock');
    expect(opts.env).not.toHaveProperty('DOCKER_CONTEXT');
    expect(opts.env).not.toHaveProperty('DOCKER_TLS_VERIFY');
    expect(opts.env).not.toHaveProperty('DOCKER_CERT_PATH');
  });
});
