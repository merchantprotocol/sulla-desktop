// SPDX-License-Identifier: GPL-2.0-or-later
export interface CaptureScreenTile {
  id: string;
  type: string;
  name: string;
  status: string;
  on: boolean;
}

export interface CaptureScreenCrop { x: number; y: number; width: number; height: number }

/** Replaces the source bound to one existing screen tile; it never creates or reassigns tiles. */
export class CaptureSourceTileReplacer {
  constructor(
    private readonly acquire: (tileId: string, deviceId: string, crop?: CaptureScreenCrop) => Promise<unknown>,
    private readonly updateAssignments: () => void,
    private readonly locked: () => boolean = () => false,
  ) {}

  async replace(tile: CaptureScreenTile, deviceId: string, name: string, crop?: CaptureScreenCrop): Promise<void> {
    if (tile.type !== 'screen') throw new Error('Only a screen tile can change screen source');
    if (this.locked()) throw new Error('Cannot change screen source during recording or shutdown');
    await this.acquire(tile.id, deviceId, crop);
    tile.name = name;
    tile.status = 'Capturing';
    tile.on = true;
    this.updateAssignments();
  }
}
