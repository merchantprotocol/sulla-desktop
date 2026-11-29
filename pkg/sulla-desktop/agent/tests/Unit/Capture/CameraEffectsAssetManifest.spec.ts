// SPDX-License-Identifier: GPL-2.0-or-later
// Replaces the asset-integrity part of the retired CE-1 Electron smoke: the shipped camera-effects
// runtime and model must be exactly the bytes the manifest pins, read from the real repository files.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

class CameraEffectsAssets {
  static readonly root = path.resolve('resources/camera-effects');

  readonly manifest = JSON.parse(readFileSync(path.join(CameraEffectsAssets.root, 'manifest.json'), 'utf8')) as {
    model:            { sha256: string };
    distributedFiles: Record<string, string>;
  };

  sha256(relativePath: string): string {
    return createHash('sha256').update(readFileSync(path.join(CameraEffectsAssets.root, relativePath))).digest('hex');
  }
}

describe('camera effects shipped assets', () => {
  const assets = new CameraEffectsAssets();

  it('every distributed file matches the sha256 the manifest pins', () => {
    // risk: supply-chain integrity, because a swapped wasm, bundle or model must never ship under a valid manifest.
    const files = Object.entries(assets.manifest.distributedFiles);
    expect(files.length).toBeGreaterThan(0);
    for (const [file, pinned] of files) expect({ file, sha256: assets.sha256(file) }).toEqual({ file, sha256: pinned });
  });

  it('the distributed segmentation model is the one the manifest names as the model', () => {
    // risk: data accuracy, because the person mask must come from the pinned model, not a different file of the same name.
    expect(assets.manifest.distributedFiles['selfie_multiclass_256x256.tflite']).toBe(assets.manifest.model.sha256);
  });
});
