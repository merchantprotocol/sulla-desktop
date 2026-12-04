// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const DOCKER_IMAGE_ID = /^(?:sha256:)?[a-f0-9]{12,64}$/i;

export class DockerDiskUsageParser {
  parseImageStoreBytes(output: string): number | undefined {
    for (const line of output.split(/\r?\n/)) {
      const columns = line.trim().split(/\s{2,}/);
      if (columns[0] === 'Images' && columns.length >= 4) return this.parseBytes(columns[3]);
    }
    return undefined;
  }

  parseUniqueImageBytes(output: string): { complete: boolean; bytesByImageId: Map<string, number> } {
    const bytesByImageId = new Map<string, number>();
    const lines = output.split(/\r?\n/);
    let inImagesSection = false;
    let headerSeen = false;
    let complete = true;

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^Images space usage:?$/i.test(trimmed)) {
        inImagesSection = true;
        continue;
      }
      if (inImagesSection && /^(?:Containers|Local Volumes|Volumes|Build Cache) space usage:?$/i.test(trimmed)) break;
      if (!inImagesSection || !trimmed) continue;
      const columns = trimmed.split(/\s{2,}/);
      if (!headerSeen) {
        if (columns.includes('REPOSITORY') && columns.includes('IMAGE ID') && columns.includes('UNIQUE SIZE')) headerSeen = true;
        continue;
      }

      if (columns.length < 8 || !DOCKER_IMAGE_ID.test(columns[2])) {
        complete = false;
        continue;
      }
      const bytes = this.parseBytes(columns[6]);
      if (bytes === undefined) {
        complete = false;
        continue;
      }
      const imageId = this.normalizeImageId(columns[2]);
      const existing = bytesByImageId.get(imageId);
      if (existing !== undefined && existing !== bytes) {
        bytesByImageId.delete(imageId);
        complete = false;
      } else {
        bytesByImageId.set(imageId, bytes);
      }
    }
    return { complete: headerSeen && complete, bytesByImageId };
  }

  uniqueBytesForImage(imageId: string, bytesByImageId: Map<string, number>): number | null {
    const normalized = this.normalizeImageId(imageId);
    const matches = [...bytesByImageId.entries()].filter(([id]) => id.startsWith(normalized) || normalized.startsWith(id));
    return matches.length === 1 ? matches[0][1] : null;
  }

  parseBytes(value: string): number | undefined {
    const match = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB|PB|KiB|MiB|GiB|TiB|PiB)?$/i.exec(value.trim());
    if (!match) return undefined;
    const unit = (match[2] ?? 'B').toUpperCase();
    const binary = unit.endsWith('IB');
    const exponent = unit === 'B' ? 0
      : unit.startsWith('K') ? 1
        : unit.startsWith('M') ? 2
          : unit.startsWith('G') ? 3
            : unit.startsWith('T') ? 4 : 5;
    const factor = (binary ? 1024 : 1000) ** exponent;
    const bytes = Math.round(Number(match[1]) * factor);
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
  }

  normalizeImageId(imageId: string): string {
    return imageId.toLowerCase().replace(/^sha256:/, '');
  }
}
