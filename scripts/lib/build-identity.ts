// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import yaml from 'yaml';

export interface GitHeadSource {
  read(): string | undefined;
}

export class GitHeadResolver implements GitHeadSource {
  constructor(private readonly cwd: string = process.cwd()) {}

  read(): string | undefined {
    try {
      const result = spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd:      this.cwd,
        encoding: 'utf8',
        stdio:    ['ignore', 'pipe', 'ignore'],
      });

      return result.status === 0 ? result.stdout.trim() : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Resolves a full build commit without making CI or local builds depend on Git being available. */
export class BuildCommitResolver {
  constructor(
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly gitHead: GitHeadSource = new GitHeadResolver(),
  ) {}

  resolve(): string {
    const ciCommit = this.normalize(this.environment.GITHUB_SHA);

    if (ciCommit) return ciCommit;

    return this.normalize(this.gitHead.read()) ?? 'unknown';
  }

  private normalize(value: string | undefined): string | undefined {
    const commit = value?.trim();

    return commit && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(commit) ? commit.toLowerCase() : undefined;
  }
}

export interface DesktopBuildIdentity {
  commitSha:             string;
  expectedVaultImage:    string;
}

/** Resolves build metadata once so the independently bundled main and renderer carry the same identity. */
export class BuildIdentityResolver {
  private readonly commitResolver: BuildCommitResolver;

  constructor(private readonly rootDir: string, environment: NodeJS.ProcessEnv = process.env) {
    this.commitResolver = new BuildCommitResolver(environment, new GitHeadResolver(rootDir));
  }

  resolve(): DesktopBuildIdentity {
    return {
      commitSha:          this.commitResolver.resolve(),
      expectedVaultImage: this.readExpectedVaultImage(),
    };
  }

  private readExpectedVaultImage(): string {
    try {
      const manifest = yaml.parse(fs.readFileSync(path.join(this.rootDir, 'packaging', 'bundled-images.yaml'), 'utf8')) as {
        images?: Array<{ name?: unknown; source?: unknown }>;
      } | undefined;
      const source = manifest?.images?.find(image => image.name === 'sulla-vault')?.source;

      return typeof source === 'string' && source.trim() ? source.trim() : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }
}
