// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { DependencyReclaimContainerExecPort, DependencyReclaimGuestCommandPort } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimTypes';

/**
 * A real agent workspace on disk: a git checkout with a committed-but-unpushed change, an
 * uncommitted edit, an untracked note, git-ignored node_modules/dist, a tracked build/ dir, and
 * scratch deps outside any repo. A fake /proc tree stands in for the container's processes so the
 * test runner's own vitest process never trips the busy guard.
 */
export class DependencyReclaimWorkspaceFixture {
  readonly base = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-deps-reclaim-'));
  readonly root: string;
  readonly repo: string;
  readonly proc = path.join(this.base, 'proc');

  /** `rootFor` places the workspace (it must end in `/workspace`), e.g. inside a fake overlay UpperDir. */
  constructor(rootFor: (base: string) => string = base => path.join(base, 'workspace')) {
    this.root = rootFor(this.base);
    this.repo = path.join(this.root, 'app');
    fs.mkdirSync(this.proc, { recursive: true });
    fs.mkdirSync(this.repo, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', this.repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });
    git('init', '-q');
    this.write('app/.gitignore', 'node_modules\ndist/\n');
    this.write('app/src/index.js', 'export const v = 1;\n');
    this.write('app/build/tracked.js', 'tracked build script\n');
    this.write('app/package-lock.json', '{}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'initial');
    this.write('app/src/feature.js', 'export const unpushed = true;\n');
    git('add', 'src/feature.js');
    git('commit', '-q', '-m', 'unpushed work');
    this.write('app/src/index.js', 'export const v = 2; // uncommitted edit\n');
    this.write('app/NOTES.md', 'untracked notes\n');
    this.write('app/node_modules/left-pad/index.js', 'x'.repeat(64 * 1024));
    this.write('app/node_modules/.package-lock.json', '{}\n');
    this.write('app/packages/web/node_modules/react/index.js', 'y'.repeat(16 * 1024));
    this.write('app/dist/bundle.js', 'z'.repeat(32 * 1024));
    this.write('scratch/node_modules/tool/index.js', 'w'.repeat(8 * 1024));
    this.write('scratch/dist/report.html', 'maybe a deliverable\n');
    this.write('scratch/venv/lib/site.py', 'not a real venv\n');
  }

  write(relative: string, content: string): void {
    const file = path.join(this.root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  exists(relative: string): boolean {
    return fs.existsSync(path.join(this.root, relative));
  }

  read(relative: string): string {
    return fs.readFileSync(path.join(this.root, relative), 'utf8');
  }

  gitStatus(): string {
    return execFileSync('git', ['-C', this.repo, 'status', '--porcelain'], { encoding: 'utf8' });
  }

  commitCount(): number {
    return Number(execFileSync('git', ['-C', this.repo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim());
  }

  /** Sets every file and directory under the workspace to `atMs` (the last install/build time). */
  ageEverything(atMs: number): void {
    const seconds = atMs / 1000;
    const visit = (target: string) => {
      const stat = fs.lstatSync(target);
      if (stat.isDirectory()) for (const entry of fs.readdirSync(target)) visit(path.join(target, entry));
      fs.utimesSync(target, seconds, seconds);
    };
    visit(this.root);
  }

  /**
   * A process visible to the busy guard, exactly as /proc/<pid>/cmdline presents it (NUL
   * separated), with its cwd and open fds as /proc symlinks when given (absolute targets).
   */
  runningProcess(pid: number, argv: string[], evidence: { cwd?: string; fds?: string[] } = {}): void {
    const dir = path.join(this.proc, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cmdline'), `${ argv.join('\0') }\0`);
    if (evidence.cwd) fs.symlinkSync(evidence.cwd, path.join(dir, 'cwd'));
    if (evidence.fds) {
      fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
      evidence.fds.forEach((target, index) => fs.symlinkSync(target, path.join(dir, 'fd', String(index + 3))));
    }
  }

  /** Lines of <proc>/self/mountinfo; `mountPoints` are written escaped, as the kernel does (\040 for a space). */
  mounts(mountPoints: string[]): void {
    fs.mkdirSync(path.join(this.proc, 'self'), { recursive: true });
    const escape = (value: string) => value.replace(/\\/g, '\\134').replace(/ /g, '\\040').replace(/\t/g, '\\011');
    const lines = mountPoints.map((point, index) => `${ 100 + index } 1 0:${ 50 + index } / ${ escape(point) } rw,relatime - tmpfs tmpfs rw`);
    fs.writeFileSync(path.join(this.proc, 'self', 'mountinfo'), `${ lines.join('\n') }\n`);
  }

  /** Every `.sulla-reclaim-*` dir left anywhere under the workspace. */
  reclaimLeftovers(): string[] {
    const found: string[] = [];
    const visit = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.name.startsWith('.sulla-reclaim-')) found.push(full); else visit(full);
      }
    };
    visit(this.root);
    return found;
  }

  dispose(): void {
    fs.rmSync(this.base, { recursive: true, force: true });
  }
}

/** Runs the reclaim command for real on this machine (stands in for `docker exec` / the VM shell). */
export class LocalCommandRunner implements DependencyReclaimContainerExecPort, DependencyReclaimGuestCommandPort {
  readonly execs: Array<{ containerName: string; args: string[] }> = [];

  exec(containerName: string, args: string[], timeoutMs: number): Promise<string> {
    this.execs.push({ containerName, args });
    return this.run(args, timeoutMs);
  }

  run(args: string[], timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(args[0], args.slice(1), { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
        if (error) reject(error); else resolve(stdout);
      });
    });
  }
}
