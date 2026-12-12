// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type {
  V7ReplayReadonlyFileHandle,
  V7ReplayReadonlyFileSystem,
  V7ReplayReadonlyStat,
} from './V7ReplayFixtureReader';

class NodeV7ReplayReadonlyFileHandle implements V7ReplayReadonlyFileHandle {
  constructor(private readonly handle: FileHandle) {}

  async stat(): Promise<V7ReplayReadonlyStat> {
    const stat = await this.handle.stat();
    return Object.freeze({
      isFile: stat.isFile(),
      size: stat.size,
      device: String(stat.dev),
      inode: String(stat.ino),
      modifiedAtMs: stat.mtimeMs,
    });
  }

  async read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<number> {
    const result = await this.handle.read(buffer, offset, length, position);
    return result.bytesRead;
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}

/** Node adapter that opens only read-only descriptors and refuses final symlinks. */
export class NodeV7ReplayReadonlyFileSystem implements V7ReplayReadonlyFileSystem {
  async realpath(path: string): Promise<string> {
    return realpath(path);
  }

  async openReadOnly(path: string): Promise<V7ReplayReadonlyFileHandle> {
    if (typeof constants.O_NOFOLLOW !== 'number') {
      throw new Error('Replay fixture reader requires no-follow file opens');
    }
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    return new NodeV7ReplayReadonlyFileHandle(handle);
  }
}
