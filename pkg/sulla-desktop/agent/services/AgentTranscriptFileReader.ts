// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { open } from 'node:fs/promises';

export interface TranscriptLine {
  sourceOffset: number;
  line: string;
  /** Exact source bytes, excluding the trailing LF, encoded so every byte is DB-safe. */
  rawLineBase64: string;
}

export interface TranscriptReadBatch {
  fileIdentity: string;
  fileSize: number;
  startsAtLineBoundary?: boolean;
  lines: TranscriptLine[];
  nextOffset: number;
  hasMore: boolean;
}

export interface TranscriptReadLimits {
  maxLines: number;
  maxBytes: number;
  /** Read nothing at or past this byte (the size the legacy import recorded); defaults to the file's size. */
  endOffset?: number;
}

export interface TranscriptFileInfo {
  fileIdentity: string;
  fileSize: number;
}

export class AgentTranscriptFileReader {
  private readonly chunkBytes = 64 * 1024;

  async inspect(filePath: string): Promise<TranscriptFileInfo> {
    const file = await open(filePath, 'r');
    try {
      const stat = await file.stat();
      return {
        fileIdentity: `${ stat.dev }:${ stat.ino }:${ stat.birthtimeMs }`,
        fileSize: stat.size,
      };
    } finally {
      await file.close();
    }
  }

  async readBatch(filePath: string, byteOffset: number, limits: TranscriptReadLimits): Promise<TranscriptReadBatch> {
    const file = await open(filePath, 'r');
    try {
      const stat = await file.stat();
      const fileIdentity = `${ stat.dev }:${ stat.ino }:${ stat.birthtimeMs }`;
      const end = Math.min(stat.size, limits.endOffset ?? stat.size);
      let startsAtLineBoundary = byteOffset === 0;
      if (byteOffset > 0 && byteOffset <= stat.size) {
        const previousByte = Buffer.allocUnsafe(1);
        const { bytesRead } = await file.read(previousByte, 0, 1, byteOffset - 1);
        startsAtLineBoundary = bytesRead === 1 && previousByte[0] === 0x0a;
      }
      const lines: TranscriptLine[] = [];
      const pending: Buffer[] = [];
      let pendingBytes = 0;
      let lineOffset = byteOffset;
      let position = byteOffset;
      let nextOffset = byteOffset;
      let consumedBytes = 0;
      const buffer = Buffer.allocUnsafe(this.chunkBytes);

      while (position < end && lines.length < limits.maxLines) {
        const bytesToRead = Math.min(buffer.length, end - position);
        const { bytesRead } = await file.read(buffer, 0, bytesToRead, position);
        if (bytesRead === 0) break;

        const chunk = buffer.subarray(0, bytesRead);
        let segmentStart = 0;
        for (let newline = chunk.indexOf(0x0a); newline !== -1; newline = chunk.indexOf(0x0a, segmentStart)) {
          const segment = chunk.subarray(segmentStart, newline);
          pending.push(Buffer.from(segment));
          pendingBytes += segment.length;
          const lineBytes = Buffer.concat(pending, pendingBytes);
          lines.push({ sourceOffset: lineOffset, line: lineBytes.toString('utf8'), rawLineBase64: lineBytes.toString('base64') });

          const currentChunkLineBytes = segment.length + 1;
          position += currentChunkLineBytes;
          consumedBytes += pendingBytes + 1;
          nextOffset = position;
          lineOffset = position;
          pending.length = 0;
          pendingBytes = 0;
          segmentStart = newline + 1;

          if (lines.length >= limits.maxLines || consumedBytes >= limits.maxBytes) break;
        }

        if (lines.length >= limits.maxLines || consumedBytes >= limits.maxBytes) break;

        const tail = chunk.subarray(segmentStart);
        if (tail.length > 0) {
          pending.push(Buffer.from(tail));
          pendingBytes += tail.length;
        }
        position = byteOffset + consumedBytes + pendingBytes;
      }

      const hitBatchLimit = lines.length >= limits.maxLines || consumedBytes >= limits.maxBytes;
      return { fileIdentity, fileSize: stat.size, startsAtLineBoundary, lines, nextOffset, hasMore: hitBatchLimit && position < end };
    } finally {
      await file.close();
    }
  }
}
