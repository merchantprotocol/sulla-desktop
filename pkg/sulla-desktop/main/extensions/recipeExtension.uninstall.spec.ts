// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RecipeExtensionImpl } from './recipeExtension';

const roots: string[] = [];
afterEach(async() => { await Promise.all(roots.splice(0).map(root => fs.promises.rm(root, { recursive: true, force: true }))) });

async function recipe(id: string, containerId: string, volume: string) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), `recipe-${ id }-`));
  roots.push(root);
  await fs.promises.writeFile(path.join(root, 'installed.lock'), 'installed');
  await fs.promises.mkdir(path.join(root, 'data'));
  await fs.promises.writeFile(path.join(root, 'data', 'record'), id);
  const extension = new RecipeExtensionImpl(id, '1.0.0', { slug: id, version: '1.0.0' } as any) as any;
  extension._dirOverride = root;
  extension._manifest = { compose: { composeFile: 'docker-compose.yml' } };
  extension.listRecipeComposeContainers = async() => ({ ids: [containerId], projects: [`project-${ id }`], exclusiveProjects: [] });
  extension.listRecipeComposeVolumes = async() => [volume];
  const commands: string[][] = [];
  extension.runDockerCommand = async(args: string[]) => { commands.push(args); return ''; };
  return { extension, root, commands };
}

describe('recipe uninstall ownership', () => {
  // Story: Jonathon can uninstall one of two recipes using the same service and image without deleting the other recipe's containers or volumes; deleteData controls only the selected recipe's data.
  // Asked: 2026-12-11 · Source: QA-FIXES-2026-12-11-BRIEF.md S2
  // Catches: broad Compose cleanup crossing recipe ownership, or deleteData removing/preserving the wrong recipe data.
  it('removes only the selected recipe resources and preserves volumes when deleteData is false', async() => {
    const first = await recipe('first', 'container-first', 'volume-first');
    const second = await recipe('second', 'container-second', 'volume-second');

    await first.extension.uninstall({ deleteData: false });

    expect(first.commands).toContainEqual(['rm', '--force', 'container-first']);
    expect(first.commands.some(args => args[0] === 'volume')).toBe(false);
    expect(first.commands.flat()).not.toContain('container-second');
    expect(first.commands.flat()).not.toContain('volume-second');
    expect(await fs.promises.readFile(path.join(first.root, 'data', 'record'), 'utf8')).toBe('first');
    expect(await second.extension.isInstalled()).toBe(true);
  });

  // Story: Jonathon can delete one recipe's owned data on uninstall without touching another recipe that shares its service and image.
  // Asked: 2026-12-11 · Source: QA-FIXES-2026-12-11-BRIEF.md S2
  // Catches: deleteData failing to remove owned volumes or crossing the recipe boundary.
  it('removes only the selected recipe volume when deleteData is true', async() => {
    const first = await recipe('first', 'container-first', 'volume-first');
    const second = await recipe('second', 'container-second', 'volume-second');

    await first.extension.uninstall({ deleteData: true });

    expect(first.commands).toContainEqual(['volume', 'rm', 'volume-first']);
    expect(first.commands.flat()).not.toContain('container-second');
    expect(first.commands.flat()).not.toContain('volume-second');
    await expect(fs.promises.access(first.root)).rejects.toThrow();
    expect(await second.extension.isInstalled()).toBe(true);
  });
});
