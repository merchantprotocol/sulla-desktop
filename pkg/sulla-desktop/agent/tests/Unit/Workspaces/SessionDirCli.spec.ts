// SPDX-License-Identifier: GPL-2.0-or-later
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The in-container CLI reads /run/secrets/sulla-ws and /usr/local/libexec, which do not exist in CI.
// Run the real script with those two paths pointed at a temp dir and a fake secret loader that records
// which directory the tool session was loaded from.
const linux = process.platform === 'linux';
let root = '';
let cli = '';
let mark = '';

function run(env: Record<string, string>, viaParent = false) {
  const base = { PATH: process.env.PATH ?? '', HOME: root, SULLA_CONTAINER_CLI: '1', ...env };
  if (!viaParent) return spawnSync('sh', [cli, 'sample/action', '{}'], { env: base, encoding: 'utf8' });
  // The agent shell scrubs the variable; an ancestor process still holds it.
  const inner = { ...base };
  delete (inner as any).SULLA_AGENT_SESSION_DIR;
  return spawnSync('sh', ['-c', `env -u SULLA_AGENT_SESSION_DIR sh '${ cli }' sample/action '{}'; echo "exit=$?" >&2`], { env: { ...base, SULLA_AGENT_SESSION_DIR: env.SULLA_AGENT_SESSION_DIR }, encoding: 'utf8' });
}

describe.skipIf(!linux)('sulla CLI SULLA_AGENT_SESSION_DIR', () => {
  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'sulla-session-dir-'));
    mark = path.join(root, 'loaded-from');
    mkdirSync(path.join(root, 'ws', 'job1'), { recursive: true });
    mkdirSync(path.join(root, 'elsewhere'), { recursive: true });
    symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'ws', 'linked'));
    const loader = path.join(root, 'secret-env.sh');
    writeFileSync(loader, `load_sulla_tool_session() { printf '%s' "$1" > '${ mark }'; exit 0; }\nload_sulla_api_token() { return 0; }\n`);
    const src = readFileSync(path.join(process.cwd(), 'resources/darwin/bin/sulla'), 'utf8');
    cli = path.join(root, 'sulla');
    writeFileSync(cli, src.replaceAll('/usr/local/libexec/sulla-secret-env.sh', loader).replaceAll('/run/secrets/sulla-ws', path.join(root, 'ws')), { mode: 0o755 });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  // Story: one writer per branch / no cross-agent identity: each agent in a shared container acts as its own session, never another's
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: a session CLI call using the wrong agent's credentials, or silently falling back to the container default
  it('uses the session dir from the environment', () => {
    const dir = path.join(root, 'ws', 'job1');
    const r = run({ SULLA_AGENT_SESSION_DIR: dir });
    expect(r.status).toBe(0);
    expect(readFileSync(mark, 'utf8')).toBe(dir);
  });

  it('recovers the session dir from an ancestor process when the shell scrubbed it', () => {
    rmSync(mark, { force: true });
    const dir = path.join(root, 'ws', 'job1');
    run({ SULLA_AGENT_SESSION_DIR: dir }, true);
    expect(existsSync(mark) ? readFileSync(mark, 'utf8') : null).toBe(dir);
  });

  it('exits 77 and never loads another identity when the session dir is invalid', () => {
    for (const bad of [path.join(root, 'ws', 'missing'), path.join(root, 'ws', 'linked'), path.join(root, 'ws', '..', 'elsewhere'), '/tmp']) {
      rmSync(mark, { force: true });
      const r = run({ SULLA_AGENT_SESSION_DIR: bad });
      expect(r.status).toBe(77);
      expect(existsSync(mark)).toBe(false);
    }
  });

  it('uses the per-container default when no session dir is set anywhere', () => {
    rmSync(mark, { force: true });
    expect(run({}).status).toBe(0);
    expect(readFileSync(mark, 'utf8')).toBe('/run/secrets/sulla-agent');
  });
});
