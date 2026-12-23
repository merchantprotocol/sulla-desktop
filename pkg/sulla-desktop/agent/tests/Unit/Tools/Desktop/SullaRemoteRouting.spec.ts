// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import type { AddressInfo } from 'node:net';

const execute = promisify(execFile);

class SullaRemoteRoutingHarness {
  private directory?: string;

  async route(command: string): Promise<string> {
    this.directory = await mkdtemp(path.join(os.tmpdir(), 'sulla-routing-'));
    const capture = path.join(this.directory, 'request.txt');
    const curl = path.join(this.directory, 'curl');
    await writeFile(curl, `#!/bin/sh\ncase "$*" in\n  *'/v1/tools/help/desktop'*) exit 22 ;;\nesac\nprintf '%s\\n' "$*" > '${ capture }'\nprintf '{"success":true}'\n`);
    await chmod(curl, 0o755);
    await execute('sh', ['resources/darwin/bin/sulla', command, '{}'], {
      cwd: process.cwd(),
      env: { ...process.env, PATH: `${ this.directory }:${ process.env.PATH }`, SULLA_TOOL_API_URL: 'http://tools.invalid' },
    });
    return await readFile(capture, 'utf8');
  }

  async reportProgressFromStdin(payload: string): Promise<{ request: string; body: string }> {
    this.directory = await mkdtemp(path.join(os.tmpdir(), 'sulla-routing-'));
    const capture = path.join(this.directory, 'request.txt');
    const bodyCapture = path.join(this.directory, 'body.txt');
    const curl = path.join(this.directory, 'curl');
    await writeFile(curl, `#!/bin/sh\ncase "$*" in\n  *'%{http_code}'*'/v1/tools/help/agents'*) printf '200'; exit 0 ;;\n  *'/v1/tools/help/agents'*) printf 'Categories: agents\\n'; exit 0 ;;\nesac\nprintf '%s\\n' "$*" > '${ capture }'\ncat > '${ bodyCapture }'\nprintf '{"success":true}'\n`);
    await chmod(curl, 0o755);
    await new Promise<void>((resolve, reject) => {
      const child = spawn('sh', ['resources/darwin/bin/sulla', 'agents/report_progress', '-'], {
        cwd: process.cwd(),
        env: { ...process.env, PATH: `${ this.directory }:${ process.env.PATH }`, SULLA_TOOL_API_URL: 'http://tools.invalid' },
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += String(chunk) });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(`sulla exited ${ code }: ${ stderr }`)));
      child.stdin.end(payload);
    });
    return { request: await readFile(capture, 'utf8'), body: await readFile(bodyCapture, 'utf8') };
  }

  async explicitEndpoint(probeStatus: number, postStatus: number, postBody: string) {
    this.directory = await mkdtemp(path.join(os.tmpdir(), 'sulla-routing-'));
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${ request.method } ${ request.url }`);
      const probe = request.method === 'GET';
      response.writeHead(probe ? probeStatus : postStatus);
      response.end(probe ? '' : postBody);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      // Exercise real curl exit codes; only the endpoint and credentials are synthetic.
      const { stdout } = await execute('sh', ['resources/darwin/bin/sulla', 'sample/action', '{}'], {
        env: {
          PATH:               process.env.PATH,
          HOME:               this.directory,
          NO_PROXY:           '127.0.0.1',
          SULLA_TOOL_API_URL: `http://127.0.0.1:${ port }`,
          SULLA_API_TOKEN:    'synthetic',
          SULLA_TOOL_SESSION: 'synthetic',
        },
      });
      return { requests, stdout };
    } finally {
      server.close();
    }
  }

  async metaExec(payload: string): Promise<{ requests: string[]; body: string; stdout: string }> {
    this.directory = await mkdtemp(path.join(os.tmpdir(), 'sulla-routing-'));
    const requests: string[] = [];
    let body = '';
    const server = createServer((request, response) => {
      const chunks: string[] = [];
      request.setEncoding('utf8');
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        const requestBody = chunks.join('');
        requests.push(`${ request.method } ${ request.url }`);
        if (request.method === 'POST') body = requestBody;
        response.writeHead(200);
        response.end(request.method === 'GET' ? 'Categories: meta\n' : 'VM execution accepted');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const { stdout } = await execute('sh', ['resources/darwin/bin/sulla', 'meta/exec', payload], {
        env: {
          PATH:               process.env.PATH,
          HOME:               this.directory,
          NO_PROXY:           '127.0.0.1',
          SULLA_TOOL_API_URL: `http://127.0.0.1:${ port }`,
          SULLA_API_TOKEN:    'synthetic',
          SULLA_TOOL_SESSION: 'synthetic',
        },
      });
      return { requests, body, stdout };
    } finally {
      server.close();
    }
  }

  async workflowRunCli(payload: string, fromStdin = false, withoutDevFd = false): Promise<{ authorization?: string; body: string; url?: string; stdout: string }> {
    this.directory = await mkdtemp(path.join(os.tmpdir(), 'sulla-routing-'));
    let cli = 'resources/darwin/bin/sulla';
    if (withoutDevFd) {
      // Simulate a guest with no /dev/fd symlink (Alpine's Lima VM) so the real curl must use /proc/self/fd.
      cli = path.join(this.directory, 'sulla');
      const source = await readFile('resources/darwin/bin/sulla', 'utf8');
      await writeFile(cli, source.replaceAll('/dev/fd', path.join(this.directory, 'missing-dev-fd')), { mode: 0o755 });
    }
    let authorization: string | undefined;
    let body = '';
    let url: string | undefined;
    const server = createServer((request, response) => {
      const chunks: string[] = [];
      request.setEncoding('utf8');
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        authorization = request.headers.authorization;
        body = chunks.join('');
        url = request.url;
        response.writeHead(200);
        response.end('workflow tool accepted');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const child = spawn('sh', [cli, 'meta/exec', fromStdin ? '-' : payload], {
        env: {
          PATH: process.env.PATH,
          HOME: this.directory,
          NO_PROXY: '127.0.0.1',
          SULLA_WORKFLOW_RUN_TOKEN: 'a'.repeat(43),
          SULLA_WORKFLOW_MANAGER_URL: `http://127.0.0.1:${ port }`,
          // These broader credentials must not survive workflow-run mode.
          SULLA_API_TOKEN: 'synthetic-broad-token',
          SULLA_TOOL_SESSION: 'synthetic-tool-session',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += String(chunk) });
      child.stderr.on('data', chunk => { stderr += String(chunk) });
      if (fromStdin) child.stdin.end(payload);
      else child.stdin.end();
      const [code] = await once(child, 'close');
      if (code !== 0) throw new Error(`sulla exited ${ code }: ${ stderr }`);
      return { authorization, body, url, stdout };
    } finally {
      server.close();
    }
  }

  async workflowRunWithManagerUrl(managerUrl: string): Promise<{ code: number; stderr: string; contactedCurl: boolean }> {
    this.directory = await mkdtemp(path.join(os.tmpdir(), 'sulla-routing-'));
    const contacted = path.join(this.directory, 'contacted');
    const curl = path.join(this.directory, 'curl');
    await writeFile(curl, `#!/bin/sh\ntouch '${ contacted }'\nexit 0\n`, { mode: 0o755 });
    const child = spawn('sh', ['resources/darwin/bin/sulla', 'meta/exec', '{}'], {
      cwd: process.cwd(),
      env: {
        PATH: `${ this.directory }:${ process.env.PATH }`,
        HOME: this.directory,
        SULLA_WORKFLOW_RUN_TOKEN: 'a'.repeat(43),
        SULLA_WORKFLOW_MANAGER_URL: managerUrl,
      },
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk) });
    child.stdin.end();
    const [code] = await once(child, 'close');
    let contactedCurl = true;
    try {
      await readFile(contacted);
    } catch {
      contactedCurl = false;
    }
    return { code: Number(code), stderr, contactedCurl };
  }

  async localDesktop(pid: number, listenerPid: number, explicitToken?: string): Promise<void> {
    this.directory = await mkdtemp(path.join(os.tmpdir(), 'sulla-routing-'));
    const capture = path.join(this.directory, 'contacted');
    const shim = path.join(this.directory, 'darwin.sh');
    // Replace only Darwin system interfaces; execute the unmodified CLI with real kill -0.
    await writeFile(shim, `uname() { echo Darwin; }
function [ { case "$2" in /etc/sulla-env|/tmp/sulla-tools.sock) return 1;; esac; builtin [ "$@"; }
function /usr/bin/plutil {
  case "$2" in pid) echo ${ pid };; port) echo 30140;; token) echo synthetic;; *) return 1;; esac
}
function /usr/sbin/lsof { [[ "$*" == "-nP -i4TCP:30140 -sTCP:LISTEN -t" ]] && echo ${ listenerPid }; }
`);
    await writeFile(path.join(this.directory, 'curl'), `#!/bin/sh
touch "$HOME/contacted"
grep -qx 'Authorization: Bearer synthetic' <&3 && printf '%s' "$*"
`, { mode: 0o755 });
    const invoke = execute('bash', ['resources/darwin/bin/sulla', 'desktop/snapshot', '{}'], {
      env: {
        HOME:               this.directory,
        PATH:               `${ this.directory }:${ process.env.PATH }`,
        BASH_ENV:           shim,
        SULLA_API_TOKEN:    explicitToken,
        SULLA_TOOL_SESSION: 'synthetic',
      },
    });
    if (pid === process.pid && listenerPid === pid) {
      expect((await invoke).stdout).toContain('http://127.0.0.1:30140/v1/tools/internal/desktop/snapshot/call');
    } else {
      await expect(invoke).rejects.toMatchObject({ code: expect.any(Number) });
      await expect(readFile(capture)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  }

  async dispose(): Promise<void> {
    if (this.directory) await rm(this.directory, { recursive: true, force: true });
  }
}

describe('agent-side sulla remote routing', () => {
  const harness = new SullaRemoteRoutingHarness();
  afterEach(() => harness.dispose());

  it.each([
    ['dead descriptor PID', 2147483647, process.pid],
    ['different listener', process.pid, process.ppid],
    ['live matching listener', process.pid, process.pid],
  ] as const)('authenticates the discovered endpoint: %s', async(_label, pid, listener) => {
    await harness.localDesktop(pid, listener);
  });

  it('does not contact a mismatched discovered listener when only the token is explicit', async() => {
    await harness.localDesktop(process.pid, process.ppid, 'synthetic');
  });

  it('explicit endpoint: a 503 discovery probe falls back to a successful proxy POST', async() => {
    const { requests, stdout } = await harness.explicitEndpoint(503, 200, 'proxy reply');
    expect(requests).toEqual(['GET /v1/tools/help/sample', 'POST /v1/proxy/sample/action']);
    expect(stdout).toBe('proxy reply');
  });

  it('explicit endpoint: an HTTP 400 tool POST prints its body and exits successfully', async() => {
    const { requests, stdout } = await harness.explicitEndpoint(200, 400, '{"error":"invalid input"}');
    expect(requests).toEqual(['GET /v1/tools/help/sample', 'POST /v1/tools/internal/sample/action/call']);
    expect(stdout).toBe('{"error":"invalid input"}');
  });

  it('routes meta/exec through the VM-backed internal tool API from an agent container CLI', async() => {
    // risk: VM execution availability — container CLI calls must reach the existing VM-backed execution route.
    const payload = JSON.stringify({ command: 'echo hi' });
    const { requests, body, stdout } = await harness.metaExec(payload);
    expect(requests).toEqual(['GET /v1/tools/help/meta', 'POST /v1/tools/internal/meta/exec/call']);
    expect(body).toBe(payload);
    expect(stdout).toBe('VM execution accepted');
  });

  it('routes desktop/snapshot to the internal tool API when live catalog help is unavailable', async() => {
    // risk: privacy — proxy fallback bypasses DesktopTargetPolicy entirely.
    const request = await harness.route('desktop/snapshot');
    expect(request).toContain('/v1/tools/internal/desktop/snapshot/call');
    expect(request).not.toContain('/v1/proxy/desktop/snapshot');
  });

  it('round-trips a quote-heavy report_progress payload from stdin', async() => {
    // risk: orchestration liveness — apostrophes and quotes in check-ins must not break shell parsing.
    const payload = JSON.stringify({ step: 'review', summary: `It's ready; reviewer said "ship it".` });
    const captured = await harness.reportProgressFromStdin(payload);
    expect(captured.request).toContain('/v1/tools/internal/agents/report_progress/call');
    expect(captured.request).toContain('--data-binary @-');
    expect(captured.body).toBe(payload);
  });

  // Story: Jonathon's scheduled workflow can invoke a generic Sulla tool from VM exec using only its active run credential
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3827
  // Catches: the guest CLI routing to the ordinary Desktop endpoint or leaking a broader session credential
  it('routes workflow-run calls to the manager internal gate with only the run bearer', async() => {
    const payload = JSON.stringify({ command: 'printf ok', target: 'vm' });
    const result = await harness.workflowRunCli(payload);

    expect(result.url).toBe('/internal/tools/meta/exec');
    expect(result.authorization).toBe(`Bearer ${ 'a'.repeat(43) }`);
    expect(result.authorization).not.toContain('synthetic-broad-token');
    expect(result.body).toBe(payload);
    expect(result.stdout).toBe('workflow tool accepted');
  });

  // Story: Jonathon's scheduled workflow can pass quote-heavy JSON through stdin without the run bearer consuming its payload
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3827 review notes
  // Catches: the Authorization header pipe replacing or truncating the caller's stdin body
  it('preserves the caller body when workflow-run JSON is read from stdin', async() => {
    const payload = JSON.stringify({ command: `printf "it's ready"`, target: 'vm' });
    const result = await harness.workflowRunCli(payload, true);

    expect(result.body).toBe(payload);
    expect(result.authorization).toBe(`Bearer ${ 'a'.repeat(43) }`);
  });

  // Story: Jonathon's Morning Report routine reads Postgres through `sulla pg/queryall` from VM exec on the Alpine guest
  // Asked: 2026-12-23 · Source: heartbeat idea lab Exp 81 (run wfp-1798066985654-xm0xad failed: "curl: Failed to open /dev/fd/3")
  // Catches: the stdin-body bearer pipe depending on a /dev/fd symlink the Lima Alpine guest does not have
  it.skipIf(process.platform !== 'linux')('delivers the run bearer and stdin body when the guest has no /dev/fd', async() => {
    const payload = JSON.stringify({ command: 'printf ok', target: 'vm' });
    const result = await harness.workflowRunCli(payload, true, true);

    expect(result.authorization).toBe(`Bearer ${ 'a'.repeat(43) }`);
    expect(result.body).toBe(payload);
    expect(result.stdout).toBe('workflow tool accepted');
  });

  // Story: Workflow-run CLI refuses non-loopback, userinfo, path-injected, or out-of-range manager URLs before invoking curl so run tokens cannot be exfiltrated
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #4351 MF-4
  // Catches: malformed SULLA_WORKFLOW_MANAGER_URL values passing loopback validation and sending the workflow bearer token to an unintended destination
  it.each([
    ['userinfo smuggling', 'http://127.0.0.1:8080@evil.invalid'],
    ['trailing path injection', 'http://127.0.0.1:8080/extra'],
    ['port zero', 'http://127.0.0.1:0'],
    ['leading zero port', 'http://127.0.0.1:08080'],
    ['port above 65535', 'http://127.0.0.1:65536'],
    ['non-http scheme', 'https://127.0.0.1:8080'],
    ['non-loopback host', 'http://192.0.2.10:8080'],
  ])('rejects invalid workflow manager URL (%s) with exit code 77 without invoking curl', async(_label, managerUrl) => {
    const result = await harness.workflowRunWithManagerUrl(managerUrl);

    expect(result.code).toBe(77);
    expect(result.contactedCurl).toBe(false);
    expect(result.stderr).toMatch(/loopback/i);
  });
});
