// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { PluginDirectoryValidator, type PluginDirectoryReport } from '../manifest/PluginDirectoryValidator.js';
import { PluginPacker } from '../pack/PluginPacker.js';

export interface CliOutput {
  out(line: string): void;
  err(line: string): void;
}

/** Exit codes: 0 ok, 1 the plugin failed validation, 2 bad command line. */
export class SullaPluginCli {
  static readonly USAGE = [
    'Usage:',
    '  sulla-plugin validate <dir>               Check sulla-plugin.json and the files against contract v1',
    '  sulla-plugin pack <dir> [--out <file>]    Validate, then write a deterministic <id>-<version>.zip and print its sha256',
  ].join('\n');

  constructor(
    private readonly output: CliOutput,
    private readonly validator: PluginDirectoryValidator = new PluginDirectoryValidator(),
    private readonly packer: PluginPacker = new PluginPacker(validator),
    private readonly cwd: string = process.cwd(),
  ) {}

  async run(argv: readonly string[]): Promise<number> {
    const [command, ...rest] = argv;
    if (!command || command === 'help' || command === '--help' || command === '-h') {
      this.output.out(SullaPluginCli.USAGE);
      return command ? 0 : 2;
    }
    const args = this.parse(rest);
    if (!args) return this.usage('expected exactly one plugin folder');
    if (command === 'validate') {
      if (args.out) return this.usage('--out only applies to pack');
      return this.validate(args.dir);
    }
    if (command === 'pack') return this.pack(args.dir, args.out);
    return this.usage(`unknown command "${ command }"`);
  }

  private async validate(dir: string): Promise<number> {
    const report = await this.validator.validate(path.resolve(this.cwd, dir));
    this.print(report);
    if (!report.ok) return 1;
    this.output.out(`✓ ${ report.manifest!.id }@${ report.manifest!.version } is valid (${ report.listing!.files.length } files, ${ report.listing!.totalBytes } bytes)`);
    return 0;
  }

  private async pack(dir: string, out?: string): Promise<number> {
    const result = await this.packer.pack(path.resolve(this.cwd, dir), out, this.cwd);
    this.print(result.report);
    if (!result.ok) return 1;
    this.output.out(`✓ packed ${ result.report.manifest!.id }@${ result.report.manifest!.version } → ${ result.zipPath } (${ result.bytes } bytes)`);
    this.output.out(`sha256 ${ result.sha256 }`);
    return 0;
  }

  private print(report: PluginDirectoryReport): void {
    for (const ignored of report.listing?.ignored ?? []) this.output.out(`  skipped ${ ignored } (dot-files are never packed)`);
    for (const warning of report.warnings) this.output.out(`⚠ ${ warning }`);
    for (const error of report.errors) this.output.err(`✗ ${ error }`);
  }

  private parse(rest: readonly string[]): { dir: string; out?: string } | null {
    const positional: string[] = [];
    let out: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--out') {
        out = rest[i + 1];
        if (!out) return null;
        i += 1;
      } else positional.push(rest[i]);
    }
    return positional.length === 1 ? { dir: positional[0], out } : null;
  }

  private usage(problem: string): number {
    this.output.err(`sulla-plugin: ${ problem }`);
    this.output.err(SullaPluginCli.USAGE);
    return 2;
  }
}
