// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type fs from 'node:fs';
import { Readable } from 'node:stream';

/**
 * Streams a byte range from a FileHandle the caller keeps owning.
 *
 * fs.createReadStream({ fd }) closes its descriptor on destroy() even with
 * autoClose:false, which broke post-read stat() checks with EBADF. This reader
 * only calls FileHandle.read(), so destroying the stream never closes the handle.
 */
export class FileHandleRangeReader {
  constructor(
    private readonly file:fs.promises.FileHandle,
    private readonly start = 0,
    private readonly length = Number.POSITIVE_INFINITY,
    private readonly chunkBytes = 4 * 1024 * 1024,
  ) {}

  stream():Readable {
    return Readable.from(this.chunks(), { objectMode:false });
  }

  async *chunks():AsyncGenerator<Buffer> {
    let position = this.start;
    let remaining = this.length;

    while (remaining > 0) {
      const want = Math.min(this.chunkBytes, remaining);
      const buffer = Buffer.allocUnsafe(want);
      const { bytesRead } = await this.file.read(buffer, 0, want, position);

      if (bytesRead === 0) return;
      position += bytesRead;
      remaining -= bytesRead;
      yield bytesRead === want ? buffer : buffer.subarray(0, bytesRead);
    }
  }
}
