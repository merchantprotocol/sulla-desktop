// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PluginDirectoryValidator, type PluginDirectoryReport } from '../manifest/PluginDirectoryValidator.js';
import { DeterministicZipWriter } from './DeterministicZipWriter.js';

export interface PackResult {
  ok:       boolean;
  report:   PluginDirectoryReport;
  /** Absolute path of the written zip (only when ok). */
  zipPath?: string;
  /** Hex sha256 of the zip bytes: the digest Sulla Cloud signs. */
  sha256?:  string;
  bytes?:   number;
}

/** Validates a plugin folder and, if it passes, writes `<id>-<version>.zip` deterministically. */
export class PluginPacker {
  constructor(
    private readonly validator: PluginDirectoryValidator = new PluginDirectoryValidator(),
    private readonly zip: DeterministicZipWriter = new DeterministicZipWriter(),
  ) {}

  /** @param outFile where to write the zip; defaults to `<cwd>/<id>-<version>.zip`. */
  async pack(dir: string, outFile?: string, cwd: string = process.cwd()): Promise<PackResult> {
    const report = await this.validator.validate(dir);
    if (!report.ok || !report.manifest || !report.listing) return { ok: false, report };

    const entries = await Promise.all(report.listing.files.map(async file => ({
      path: file,
      data: await fs.promises.readFile(path.join(dir, ...file.split('/'))),
    })));
    const bytes = this.zip.write(entries);
    const zipPath = path.resolve(cwd, outFile ?? `${ report.manifest.id }-${ report.manifest.version }.zip`);
    const insideSource = path.relative(path.resolve(dir), zipPath);
    if (!insideSource.startsWith('..') && !path.isAbsolute(insideSource)) {
      return { ok: false, report: { ...report, ok: false, errors: [`write the zip outside the plugin folder (got ${ zipPath })`] } };
    }
    await fs.promises.mkdir(path.dirname(zipPath), { recursive: true });
    await fs.promises.writeFile(zipPath, bytes);
    return { ok: true, report, zipPath, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  }
}
