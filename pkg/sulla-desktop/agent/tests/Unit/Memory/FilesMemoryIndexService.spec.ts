// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FilesMemoryIndexService,
  type FilesMemoryIndexFileHandle,
  type FilesMemoryIndexFs,
} from '../../../memory/FilesMemoryIndexService';

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('FilesMemoryIndexService', () => {
  const tempRoots: string[] = [];

  async function makeTempRoot(prefix = 'sulla-files-mem-'): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  async function writeMemoryIndex(root: string, content: string | Buffer): Promise<string> {
    const memoryDir = path.join(root, 'Memory');
    await fsp.mkdir(memoryDir, { recursive: true });
    const filePath = path.join(memoryDir, 'MEMORY.md');
    await fsp.writeFile(filePath, content);
    return filePath;
  }

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  // Story: Agents receive a readable Memory/MEMORY.md index prefixed with its canonical container path
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC4)
  // Catches: missing canonical Source header, unnormalized CRLF/BOM corruption, or noisy warnings on healthy reads
  it('reads Memory/MEMORY.md with the canonical Source header, strips BOM, normalizes line endings, and emits zero warnings', async () => {
    const root = await makeTempRoot();
    const warn = vi.fn();
    await writeMemoryIndex(root, '\uFEFF# Memory Index\r\n- [Memory/sulla/infra.md](Memory/sulla/infra.md) — Infra map\r\n');

    const service = new FilesMemoryIndexService({
      resolveRoot: () => root,
      logger: { warn },
    });

    const result = await service.readIndex();

    expect(result).toBe([
      FilesMemoryIndexService.SOURCE_HEADER,
      '# Memory Index',
      '- [Memory/sulla/infra.md](Memory/sulla/infra.md) — Infra map',
    ].join('\n'));
    expect(warn).not.toHaveBeenCalled();
  });

  // Story: Oversized Memory/MEMORY.md files are strictly capped at 200 total lines with an explicit truncation notice
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC5)
  // Catches: emitting more than 200 lines total or omitting the truncation notice when lines are dropped
  it('enforces the exact 200-line total cap and appends the truncation notice only when exceeded', async () => {
    const root = await makeTempRoot();
    const warn = vi.fn();
    const service = new FilesMemoryIndexService({ resolveRoot: () => root, logger: { warn } });

    // Exactly 199 body lines + 1 header line = 200 lines total -> must NOT truncate.
    const exactLines = Array.from({ length: 199 }, (_, idx) => `- line ${ idx + 1 }`).join('\n');
    await writeMemoryIndex(root, exactLines);
    const exactResult = await service.readIndex();
    expect(exactResult).not.toBeNull();
    expect(exactResult!.split('\n')).toHaveLength(200);
    expect(exactResult).not.toContain(FilesMemoryIndexService.TRUNCATION_NOTICE);

    // 250 body lines -> capped at <= 200 total lines including header + truncation notice.
    const oversizedLines = Array.from({ length: 250 }, (_, idx) => `- line ${ idx + 1 }`).join('\n');
    await writeMemoryIndex(root, oversizedLines);
    const truncated = await service.readIndex();
    expect(truncated).not.toBeNull();
    const lines = truncated!.split('\n');
    expect(lines.length).toBeLessThanOrEqual(FilesMemoryIndexService.DEFAULT_MAX_LINES);
    expect(Buffer.byteLength(truncated!, 'utf8')).toBeLessThanOrEqual(FilesMemoryIndexService.DEFAULT_MAX_BYTES);
    expect(lines[0]).toBe(FilesMemoryIndexService.SOURCE_HEADER);
    expect(lines[lines.length - 1]).toBe(FilesMemoryIndexService.TRUNCATION_NOTICE);
    expect(warn).not.toHaveBeenCalled();
  });

  // Story: Multi-byte UTF-8 content capped at 8,192 bytes or past the 8,704-byte read limit never emits replacement chars or lone surrogates
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC5)
  // Catches: splitting 3-byte CJK/curly-quote or 4-byte emoji sequences across either the 8,192-byte cap or the 8,704-byte readLimit
  it('enforces the 8,192-byte UTF-8 cap without splitting multi-byte emoji, CJK, or curly quotes across 8,192 or 8,704 byte boundaries', async () => {
    const root = await makeTempRoot();
    const warn = vi.fn();
    const service = new FilesMemoryIndexService({ resolveRoot: () => root, logger: { warn } });

    // Test every byte alignment (0..3) so a 4-byte emoji / 3-byte CJK / 3-byte curly quote lands right on the cut boundary.
    const patterns = [
      { label: 'emoji-near-8192', unit: '🚀', repeat: 2_100 }, // 8,400 bytes (between 8,192 and 8,704)
      { label: 'cjk-near-8192', unit: '漢', repeat: 2_800 }, // 8,400 bytes
      { label: 'quotes-near-8192', unit: '“”', repeat: 1_400 }, // 8,400 bytes
      { label: 'emoji-over-readlimit', unit: '😀', repeat: 3_000 }, // 12,000 bytes (past 8,704 readLimit)
      { label: 'cjk-over-readlimit', unit: '測', repeat: 4_000 }, // 12,000 bytes (past 8,704 readLimit)
    ];

    for (const { label, unit, repeat } of patterns) {
      for (const pad of [0, 1, 2, 3]) {
        const body = `${ 'a'.repeat(pad) }${ unit.repeat(repeat) }`;
        await writeMemoryIndex(root, body);
        const result = await service.readIndex();

        expect(result, `${ label } pad=${ pad }`).not.toBeNull();
        expect(Buffer.byteLength(result!, 'utf8'), `${ label } pad=${ pad } byte cap`).toBeLessThanOrEqual(8_192);
        expect(result!.split('\n').length, `${ label } pad=${ pad } line cap`).toBeLessThanOrEqual(200);
        expect(result!, `${ label } pad=${ pad } notice`).toContain(FilesMemoryIndexService.TRUNCATION_NOTICE);
        expect(result!.includes('\uFFFD'), `${ label } pad=${ pad } U+FFFD`).toBe(false);
        expect(hasLoneSurrogate(result!), `${ label } pad=${ pad } lone surrogate`).toBe(false);
      }
    }

    // Even if the first 8,704 bytes are mostly trailing spaces after a short note, overflowing readLimit still appends the truncation notice.
    await writeMemoryIndex(root, `- short note\n${ ' '.repeat(9_500) }\n- hidden tail`);
    const spaceOverflow = await service.readIndex();
    expect(spaceOverflow).not.toBeNull();
    expect(spaceOverflow).toContain(FilesMemoryIndexService.TRUNCATION_NOTICE);
    expect(Buffer.byteLength(spaceOverflow!, 'utf8')).toBeLessThanOrEqual(8_192);
    expect(warn).not.toHaveBeenCalled();
  });

  // Story: Embedded <file_memory_index> or </file_memory_index> tags inside MEMORY.md cannot break prompt XML framing or RecallDedupe
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC4)
  // Catches: unescaped closing tags prematurely terminating <file_memory_index>
  it('neutralizes embedded <file_memory_index> and </file_memory_index> tags case-insensitively', async () => {
    const root = await makeTempRoot();
    await writeMemoryIndex(root, [
      '- note with </file_memory_index> breakout attempt',
      '- nested <file_memory_index> tag and </FILE_MEMORY_INDEX> uppercase tag',
    ].join('\n'));

    const result = await new FilesMemoryIndexService({ resolveRoot: () => root }).readIndex();

    expect(result).not.toBeNull();
    expect(result).not.toMatch(/<\/?file_memory_index\b/i);
    expect(result).toContain('&lt;/file_memory_index>');
    expect(result).toContain('&lt;file_memory_index>');
    expect(result).toContain('&lt;/FILE_MEMORY_INDEX>');
  });

  // Story: Missing, empty, whitespace-only, or BOM-only Memory/MEMORY.md degrades silently without warnings or filesystem writes
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC6)
  // Catches: noisy logger.warn spam on fresh installs, thrown exceptions, or creating Memory/MEMORY.md on read
  it('returns null silently with zero warnings and zero created files for missing, empty, whitespace-only, or BOM-only index', async () => {
    const root = await makeTempRoot();
    const warn = vi.fn();
    const service = new FilesMemoryIndexService({ resolveRoot: () => root, logger: { warn } });

    // Missing Memory/ directory entirely.
    expect(await service.readIndex()).toBeNull();
    expect(await fsp.readdir(root)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();

    // Existing Memory/ directory without MEMORY.md.
    await fsp.mkdir(path.join(root, 'Memory'));
    expect(await service.readIndex()).toBeNull();
    expect(await fsp.readdir(path.join(root, 'Memory'))).toEqual([]);
    expect(warn).not.toHaveBeenCalled();

    // Empty, whitespace-only, and BOM-only files.
    for (const blank of ['', '   \n\t\r\n  ', '\uFEFF', '\uFEFF  \n\t ']) {
      await writeMemoryIndex(root, blank);
      expect(await service.readIndex()).toBeNull();
    }

    // ENOTDIR from fs also degrades silently without warning.
    const enotdirErr = Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
    const enotdirService = new FilesMemoryIndexService({
      resolveRoot: () => '/synthetic-root',
      fs: {
        realpath: async (p) => p,
        lstat: async () => { throw enotdirErr; },
        open: vi.fn(),
      },
      logger: { warn },
    });
    expect(await enotdirService.readIndex()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  // Story: Symlinked Memory/ or MEMORY.md paths and protected wallet/vault/quarantine roots fail open without leaking content
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC6)
  // Catches: reading files outside the Sulla Files root via symlinks or accessing sealed wallet/vault/quarantine paths
  it('rejects symlink MEMORY.md, symlink Memory/ directory, and protected wallet/vault/quarantine roots with metadata-only warnings', async () => {
    const outsideDir = await makeTempRoot('sulla-outside-');
    const secretMarker = 'OUTSIDE_SECRET_CONTENT_NEVER_LEAK';
    const outsideFile = path.join(outsideDir, 'outside.md');
    await fsp.writeFile(outsideFile, secretMarker);

    // 1. Symlink MEMORY.md escaping root.
    const rootWithSymlinkFile = await makeTempRoot();
    await fsp.mkdir(path.join(rootWithSymlinkFile, 'Memory'));
    await fsp.symlink(outsideFile, path.join(rootWithSymlinkFile, 'Memory', 'MEMORY.md'));
    const warnFile = vi.fn();
    const res1 = await new FilesMemoryIndexService({ resolveRoot: () => rootWithSymlinkFile, logger: { warn: warnFile } }).readIndex();
    expect(res1).toBeNull();
    expect(warnFile).toHaveBeenCalledTimes(1);
    expect(warnFile.mock.calls[0][0]).not.toContain(secretMarker);

    // 2. Symlink Memory/ directory escaping root.
    const outsideMemoryDir = path.join(outsideDir, 'MemoryTarget');
    await fsp.mkdir(outsideMemoryDir);
    await fsp.writeFile(path.join(outsideMemoryDir, 'MEMORY.md'), secretMarker);
    const rootWithSymlinkDir = await makeTempRoot();
    await fsp.symlink(outsideMemoryDir, path.join(rootWithSymlinkDir, 'Memory'));
    const warnDir = vi.fn();
    const res2 = await new FilesMemoryIndexService({ resolveRoot: () => rootWithSymlinkDir, logger: { warn: warnDir } }).readIndex();
    expect(res2).toBeNull();
    expect(warnDir).toHaveBeenCalledTimes(1);
    expect(warnDir.mock.calls[0][0]).not.toContain(secretMarker);

    // 3. Protected wallet / vault / quarantine roots never call fs.open.
    for (const protectedSegment of ['wallet', 'wallets', 'crypto-wallet', 'vault', 'vaults', 'private-files-quarantine']) {
      const open = vi.fn();
      const warnProtected = vi.fn();
      const fakeFs: FilesMemoryIndexFs = {
        realpath: vi.fn(async (p) => p),
        lstat: vi.fn(),
        open,
      };
      const service = new FilesMemoryIndexService({
        resolveRoot: () => `/tmp/${ protectedSegment }/files`,
        fs: fakeFs,
        logger: { warn: warnProtected },
      });
      expect(await service.readIndex()).toBeNull();
      expect(open).not.toHaveBeenCalled();
      expect(warnProtected).toHaveBeenCalledTimes(1);
    }
  });

  // Story: Binary NUL files, unreadable files (EACCES), ambiguous roots, TOCTOU swaps, and hung mounts fail open cleanly and close handles
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC6)
  // Catches: crashes, leaked file contents in warnings, leaked descriptors on TOCTOU/timeout, or turns blocking forever on hung mounts
  it('fails open on binary NUL bytes, EACCES, ambiguous root error, TOCTOU inode swap, and mount timeout', async () => {
    // 1. Binary file with NUL byte -> null, metadata-only warning with no file bytes leaked.
    const root = await makeTempRoot();
    const binarySecret = 'BINARY_PAYLOAD_SECRET_999';
    await writeMemoryIndex(root, Buffer.concat([Buffer.from(binarySecret), Buffer.from([0x00]), Buffer.from('tail')]));
    const warnBinary = vi.fn();
    expect(await new FilesMemoryIndexService({ resolveRoot: () => root, logger: { warn: warnBinary } }).readIndex()).toBeNull();
    expect(warnBinary).toHaveBeenCalledTimes(1);
    expect(warnBinary.mock.calls[0][0]).toContain('binary NUL');
    expect(warnBinary.mock.calls[0][0]).not.toContain(binarySecret);

    // 2. Unreadable permissions (EACCES) via injected fs (deterministic even under root in Linux containers).
    const warnEacces = vi.fn();
    const eaccesError = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const fakeEaccesFs: FilesMemoryIndexFs = {
      realpath: async (p) => p,
      lstat: async (p) => ({
        isDirectory: () => !p.endsWith('MEMORY.md'),
        isFile: () => p.endsWith('MEMORY.md'),
        isSymbolicLink: () => false,
        dev: 1,
        ino: p.endsWith('MEMORY.md') ? 20 : 10,
      }),
      open: async () => { throw eaccesError; },
    };
    const eaccesService = new FilesMemoryIndexService({
      resolveRoot: () => '/synthetic-files-root',
      fs: fakeEaccesFs,
      logger: { warn: warnEacces },
    });
    expect(await eaccesService.readIndex()).toBeNull();
    expect(warnEacces).toHaveBeenCalledTimes(1);
    expect(warnEacces.mock.calls[0][0]).toContain('EACCES');

    // 3. Ambiguous root resolver throws -> null + metadata warning.
    const warnRoot = vi.fn();
    const rootErrService = new FilesMemoryIndexService({
      resolveRoot: () => { throw new Error('Ambiguous Sulla Files root'); },
      logger: { warn: warnRoot },
    });
    expect(await rootErrService.readIndex()).toBeNull();
    expect(warnRoot).toHaveBeenCalledTimes(1);
    expect(warnRoot.mock.calls[0][0]).toContain('Ambiguous Sulla Files root');

    // 4. TOCTOU swap of Memory/ directory inode across open() -> rejects and closes opened handle.
    const closeHandle = vi.fn(async () => undefined);
    const warnToctou = vi.fn();
    let memoryDirLstatCount = 0;
    const toctouFs: FilesMemoryIndexFs = {
      realpath: async (p) => p,
      lstat: async (p) => {
        if (p.endsWith('MEMORY.md')) {
          return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, dev: 1, ino: 200 };
        }
        if (p.endsWith(`${ path.sep }Memory`)) {
          memoryDirLstatCount++;
          return {
            isDirectory: () => true,
            isFile: () => false,
            isSymbolicLink: () => false,
            dev: 1,
            ino: memoryDirLstatCount === 1 ? 100 : 999,
          };
        }
        return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, dev: 1, ino: 1 };
      },
      open: async (): Promise<FilesMemoryIndexFileHandle> => ({
        stat: async () => ({ isFile: () => true, dev: 1, ino: 200 }),
        read: async () => ({ bytesRead: 0 }),
        close: closeHandle,
      }),
    };
    const toctouService = new FilesMemoryIndexService({
      resolveRoot: () => '/synthetic-files-root',
      fs: toctouFs,
      logger: { warn: warnToctou },
    });
    expect(await toctouService.readIndex()).toBeNull();
    expect(closeHandle).toHaveBeenCalledTimes(1);
    expect(warnToctou).toHaveBeenCalledTimes(1);

    // 5. Hung mount exceeds timeoutMs -> resolves null at timeoutMs, logs timeout warning, and closes late handle if it eventually opens.
    vi.useFakeTimers();
    const warnTimeout = vi.fn();
    const lateClose = vi.fn(async () => undefined);
    let resolveOpen!: (handle: FilesMemoryIndexFileHandle) => void;
    const hungFs: FilesMemoryIndexFs = {
      realpath: async (p) => p,
      lstat: async (p) => ({
        isDirectory: () => !p.endsWith('MEMORY.md'),
        isFile: () => p.endsWith('MEMORY.md'),
        isSymbolicLink: () => false,
        dev: 1,
        ino: p.endsWith('MEMORY.md') ? 20 : 10,
      }),
      open: () => new Promise<FilesMemoryIndexFileHandle>((resolve) => { resolveOpen = resolve; }),
    };
    const timeoutService = new FilesMemoryIndexService({
      resolveRoot: () => '/synthetic-files-root',
      fs: hungFs,
      timeoutMs: 250,
      logger: { warn: warnTimeout },
    });
    const pendingRead = timeoutService.readIndex();
    await vi.advanceTimersByTimeAsync(250);
    expect(await pendingRead).toBeNull();
    expect(warnTimeout).toHaveBeenCalledTimes(1);
    expect(warnTimeout.mock.calls[0][0]).toContain('Timed out');

    // Late open resolution after timeout must still close the descriptor cleanly.
    resolveOpen({
      stat: async () => ({ isFile: () => true, dev: 1, ino: 20 }),
      read: async () => ({ bytesRead: 0 }),
      close: lateClose,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(lateClose).toHaveBeenCalledTimes(1);
  });
});
