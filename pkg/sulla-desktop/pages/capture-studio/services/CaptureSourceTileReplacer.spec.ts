// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { CaptureSourceTileReplacer } from './CaptureSourceTileReplacer';

describe('CaptureSourceTileReplacer', () => {
  it('replaces only the selected existing monitor tile', async() => {
    // risk: source isolation — changing one monitor must not add a tile or replace another stream.
    const tiles = [
      { id: 'screen', type: 'screen', name: 'Display 1', status: 'Capturing', on: true },
      { id: 'custom_screen', type: 'screen', name: 'Display 2', status: 'Capturing', on: true },
    ];
    const originalOther = { ...tiles[0] };
    const acquire = vi.fn(async() => ({}));
    const update = vi.fn();
    const replacer = new CaptureSourceTileReplacer(acquire, update);

    await replacer.replace(tiles[1], 'window:editor', 'Editor');

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(acquire).toHaveBeenCalledWith('custom_screen', 'window:editor', undefined);
    expect(tiles).toHaveLength(2);
    expect(tiles[0]).toEqual(originalOther);
    expect(tiles[1]).toMatchObject({ id: 'custom_screen', name: 'Editor', status: 'Capturing', on: true });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('does not mutate the tile when acquiring the new source fails', async() => {
    // risk: stream custody — failed acquisition must preserve the currently selected live tile.
    const tile = { id: 'screen', type: 'screen', name: 'Display', status: 'Capturing', on: true };
    const replacer = new CaptureSourceTileReplacer(async() => { throw new Error('permission denied'); }, vi.fn());

    await expect(replacer.replace(tile, 'window:editor', 'Editor')).rejects.toThrow('permission denied');
    expect(tile).toEqual({ id: 'screen', type: 'screen', name: 'Display', status: 'Capturing', on: true });
  });

  it('refuses to replace a recorder-owned screen tile while capture is locked', async() => {
    // risk: recording track custody — a device/area switch cannot end a track owned by the recorder.
    const tile = { id: 'screen', type: 'screen', name: 'Display', status: 'Capturing', on: true };
    const acquire = vi.fn(async() => ({}));
    const update = vi.fn();
    const replacer = new CaptureSourceTileReplacer(acquire, update, () => true);

    await expect(replacer.replace(tile, 'window:editor', 'Editor')).rejects.toThrow('Cannot change screen source');

    expect(acquire).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(tile).toEqual({ id: 'screen', type: 'screen', name: 'Display', status: 'Capturing', on: true });
  });

  it('routes selected-area crops through the same tile replacement and assignment path', async() => {
    // risk: source custody — area capture must replace only its screen tile and refresh preview assignments.
    const tile = { id: 'screen:secondary', type: 'screen', name: 'Display', status: 'Capturing', on: true };
    const crop = { x: 0.1, y: 0.2, width: 0.5, height: 0.4 };
    const acquire = vi.fn(async() => ({}));
    const update = vi.fn();
    const replacer = new CaptureSourceTileReplacer(acquire, update);

    await replacer.replace(tile, 'screen:secondary', 'Display (selected area)', crop);

    expect(acquire).toHaveBeenCalledWith('screen:secondary', 'screen:secondary', crop);
    expect(tile).toMatchObject({ name: 'Display (selected area)', status: 'Capturing', on: true });
    expect(update).toHaveBeenCalledTimes(1);
  });
});
